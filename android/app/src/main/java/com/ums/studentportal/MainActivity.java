package com.ums.studentportal;

import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.view.WindowManager;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.ServerPath;
import java.io.File;

public class MainActivity extends BridgeActivity {
    private final Handler handler = new Handler(Looper.getMainLooper());
    private final Runnable startupDeadline = () -> {
        if (WebUpdates.get(this).timeout()) recreate();
    };

    @Override
    public void onCreate(Bundle savedInstanceState) {
        if (!BuildConfig.DEBUG) getWindow().addFlags(WindowManager.LayoutParams.FLAG_SECURE);
        File dir = WebUpdates.get(this).directory();
        if (dir != null) {
            bridgeBuilder.setServerPath(new ServerPath(ServerPath.PathType.BASE_PATH, dir.getAbsolutePath()));
        }
        registerPlugin(AppUpdaterPlugin.class);
        registerPlugin(CredentialVaultPlugin.class);
        super.onCreate(savedInstanceState);
    }

    @Override
    public void onResume() {
        super.onResume();
        handler.postDelayed(startupDeadline, 15_000);
        WebUpdates.get(this).check();
    }

    @Override
    public void onPause() {
        handler.removeCallbacks(startupDeadline);
        super.onPause();
    }
}
