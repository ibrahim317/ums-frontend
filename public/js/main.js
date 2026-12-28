import { fetchGPA, fetchYearWorkGrades } from './api.js';
import { appState } from './services/AppState.js';
import { UpdaterService } from './services/UpdaterService.js';
import {
    initSearch,
    setSearchSyncing,
    setGPAData,
    addYearWorkData,
    getSearchControllerInstance,
    getSearchServiceInstance
} from './search.js';
import { SavedAccountsController } from './controllers/SavedAccountsController.js';
import { AuthController } from './controllers/AuthController.js';
import { DashboardController } from './controllers/DashboardController.js';
import { PasswordResetController } from './controllers/PasswordResetController.js';
import { UpdateCredentialsController } from './controllers/UpdateCredentialsController.js';
import { ScheduleService } from './services/ScheduleService.js';
import { ScheduleController } from './controllers/ScheduleController.js';
import { Dialog } from './utils/Dialog.js';
import { migrateCredentials } from './services/CredentialService.js';
import { StorageService } from './services/StorageService.js';
import { isAuthenticated } from './auth.js';

/**
 * Main Application Bootstrapper
 * Orchestrates instantiating OOP controllers, initializing state,
 * and linking DOM event listeners on load.
 */
document.addEventListener('DOMContentLoaded', async () => {
    try {
        await migrateCredentials(new StorageService());
    } catch {
        // Don't enter the dashboard with partially migrated credentials.
        const message = document.createElement('p');
        message.setAttribute('role', 'alert');
        message.textContent = 'تعذّر تجهيز بياناتك. تأكد من توفر مساحة على الجهاز ثم أعد المحاولة. لا تحذف التطبيق أو تمسح بياناته.';
        const retry = document.createElement('button');
        retry.className = 'secondary-btn';
        retry.textContent = 'إعادة المحاولة';
        retry.addEventListener('click', () => location.reload());
        document.querySelector('.login-card').replaceChildren(message, retry);
        return;
    }
    // 1. Initialize confirmation dialog controls
    Dialog.init();

    // 2. Instantiate application logic services
    const updaterService = new UpdaterService();
    const savedAccountsController = new SavedAccountsController();

    // 3. Initialize the Subject Search engine
    initSearch(async () => {
        if (!isAuthenticated()) return;
        setSearchSyncing(true);
        try {
            // Fetch GPA if not cached
            if (!appState.cachedGPAData) {
                const response = await fetchGPA(false);
                const data = await response.json();
                if (data.success) {
                    appState.cachedGPAData = data.data;
                    appState.gpaCacheTime = data.updatedAt;
                    setGPAData(data.data);
                    
                    const searchController = getSearchControllerInstance();
                    if (searchController) searchController.setSearchUnlocked(true);
                } else {
                    throw new Error(data.error || 'فشلت مزامنة السجل الأكاديمي.');
                }
            } else {
                const searchController = getSearchControllerInstance();
                if (searchController) searchController.setSearchUnlocked(true);
            }

            // Prefetch other academic years to search index
            if (appState.cachedAcademicYears && Array.isArray(appState.cachedAcademicYears)) {
                for (const year of appState.cachedAcademicYears) {
                    if (!appState.cachedYearWorkData.has(year.Value)) {
                        const response = await fetchYearWorkGrades(year.Value, false);
                        const data = await response.json();
                        if (data.success) {
                            appState.cachedYearWorkData.set(year.Value, { data: data.data, updatedAt: data.updatedAt });
                            addYearWorkData(year.Text, data.data);
                        }
                    }
                }
            }
        } catch (err) {
            console.error('مزامنة البحث فشلت:', err);
            alert('فشلت المزامنة: ' + (err.message || String(err) || 'خطأ غير معروف'));
        } finally {
            setSearchSyncing(false);
        }
    });

    const searchController = getSearchControllerInstance();
    const searchService = getSearchServiceInstance();

    // 4. Instantiate Auth, Password Reset, Update Credentials & Dashboard Controllers
    const passwordResetController = new PasswordResetController();
    const updateCredentialsController = new UpdateCredentialsController();

    const authController = new AuthController(
        savedAccountsController,
        // OnAuthSuccess callback
        (authMeta) => {
            dashboardController.initializeDashboard(authMeta);
        },
        // OnLogout callback
        () => {
            dashboardController.resetUI();
        },
        passwordResetController
    );

    const dashboardController = new DashboardController(
        searchService,
        updaterService,
        () => authController.performLogout(),
        searchController,
        passwordResetController,
        updateCredentialsController
    );

    const scheduleService = new ScheduleService();
    const scheduleController = new ScheduleController(scheduleService, dashboardController);
    dashboardController.setScheduleController(scheduleController);

    // 5. Initialize event listeners inside controllers
    passwordResetController.init();
    updateCredentialsController.init();
    authController.init();
    dashboardController.init();
    scheduleController.init();

    // 6. Bind search button events in navigation header
    const searchNavBtn = document.getElementById('search-nav-btn');
    if (searchNavBtn && searchController) {
        searchNavBtn.addEventListener('click', () => {
            if (isAuthenticated()) searchController.openSearch();
        });
    }

    // 7. Render saved credentials list
    savedAccountsController.render();

    // Signal local startup before any network-dependent result. Never reload an active session.
    authController.checkAuthStatus();
    void updaterService.webReady();
    updaterService.checkUpdates(false);
});
