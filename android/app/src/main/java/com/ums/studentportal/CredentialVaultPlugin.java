package com.ums.studentportal;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.plugin.util.HttpRequestHandler;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/** There is intentionally no bridge operation that returns a saved password. */
@CapacitorPlugin(name = "CredentialVault")
public class CredentialVaultPlugin extends Plugin {
    private static final String LOGIN = "https://ums.asu.edu.eg/App/Login_Form";
    private final ExecutorService worker = Executors.newSingleThreadExecutor();
    private CredentialVault vault;

    @Override
    public void load() {
        vault = new CredentialVault(getContext());
    }

    @Override
    protected void handleOnDestroy() {
        worker.shutdownNow();
    }

    @PluginMethod
    public void save(PluginCall call) {
        worker.execute(() -> {
            try {
                vault.save(call.getString("username"), call.getString("password"));
                call.resolve();
            } catch (Exception e) {
                call.reject("Credential storage unavailable", "VAULT_UNAVAILABLE");
            }
        });
    }

    @PluginMethod
    public void forget(PluginCall call) {
        worker.execute(() -> {
            try {
                vault.forget(call.getString("username"));
                call.resolve();
            } catch (Exception e) {
                call.reject("Cannot remove saved account", "VAULT_UNAVAILABLE");
            }
        });
    }

    @PluginMethod
    public void available(PluginCall call) {
        worker.execute(() -> {
            try {
                Arrays.fill(vault.open(call.getString("username")), (byte) 0);
                call.resolve(new JSObject().put("available", true));
            } catch (Exception e) {
                call.resolve(new JSObject().put("available", false));
            }
        });
    }

    private static String encode(String value) throws Exception {
        return URLEncoder.encode(value, "UTF-8");
    }

    @PluginMethod
    public void login(PluginCall call) {
        worker.execute(() -> {
            String username = call.getString("username");
            String token = call.getString("verificationToken", "");
            String cookies = call.getString("cookies", "");
            if (token.isEmpty() || cookies.contains("\r") || cookies.contains("\n")) {
                call.reject("Invalid login parameters");
                return;
            }
            byte[] password;
            try {
                password = vault.open(username);
            } catch (Exception e) {
                call.reject("Sign in again", "VAULT_UNAVAILABLE");
                return;
            }
            try {
                // Fixed destination and header names. Only the UMS cookie comes from the form GET.
                JSObject headers = new JSObject();
                headers.put("Content-Type", "application/x-www-form-urlencoded");
                headers.put("Origin", "https://ums.asu.edu.eg");
                headers.put("Referer", LOGIN);
                headers.put("User-Agent", "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:151.0) Gecko/20100101 Firefox/151.0");
                headers.put("Cookie", cookies);
                JSObject request = new JSObject();
                request.put("url", LOGIN);
                request.put("headers", headers);
                request.put("connectTimeout", 5000);
                request.put("readTimeout", 25000);
                request.put("disableRedirects", true);
                request.put("data", "__RequestVerificationToken=" + encode(token)
                    + "&DomainName=%40cis.asu.edu.eg&DomainName=&LoginName=" + encode(username)
                    + "&password=" + encode(new String(password, StandardCharsets.UTF_8)) + "&RememberMe=false");
                PluginCall login = new PluginCall(null, "CredentialVault", "-1", "login", request);
                JSObject response = HttpRequestHandler.request(login, "POST", getBridge());
                // Only the status and response headers are needed for session establishment.
                JSObject result = new JSObject();
                result.put("status", response.getInt("status"));
                org.json.JSONObject received = response.getJSONObject("headers");
                JSObject sessionHeaders = new JSObject();
                java.util.Iterator<String> names = received.keys();
                while (names.hasNext()) {
                    String name = names.next();
                    if ("set-cookie".equalsIgnoreCase(name) || "location".equalsIgnoreCase(name)) {
                        sessionHeaders.put(name, received.get(name));
                    }
                }
                result.put("headers", sessionHeaders);
                result.put("data", "");
                call.resolve(result);
            } catch (Exception e) {
                call.reject("UMS connection failed", "UMS_CONNECTION_FAILED");
            } finally {
                Arrays.fill(password, (byte) 0);
            }
        });
    }
}
