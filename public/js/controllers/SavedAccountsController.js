import { getSavedAccounts, removeAccount } from '../auth.js';
import { ScheduleService } from '../services/ScheduleService.js';
import { Dialog } from '../utils/Dialog.js';
import { available, isAndroid } from '../services/CredentialService.js';

/**
 * SavedAccountsController - Controls UI list of saved user accounts,
 * triggers quick login on click, and handles removal confirmations.
 */
export class SavedAccountsController {
    constructor(loginFormId = 'login-form', usernameInputId = 'username', passwordInputId = 'password') {
        this.loginForm = document.getElementById(loginFormId);
        this.usernameInput = document.getElementById(usernameInputId);
        this.passwordInput = document.getElementById(passwordInputId);
    }

    /**
     * Renders saved accounts list from localStorage.
     */
    render() {
        const savedAccountsSection = document.getElementById('saved-accounts-section');
        const savedAccountsList = document.getElementById('saved-accounts-list');

        if (!savedAccountsSection || !savedAccountsList) return;

        const accounts = getSavedAccounts();

        if (accounts.length === 0) {
            savedAccountsSection.classList.add('hidden');
            return;
        }

        savedAccountsSection.classList.remove('hidden');
        savedAccountsList.innerHTML = '';

        accounts.forEach(acc => {
            const item = document.createElement('div');
            item.className = 'saved-account-item';

            const firstLetter = acc.username ? acc.username.charAt(0).toUpperCase() : 'U';

            item.innerHTML = `
                <div class="saved-account-info">
                    <div class="saved-account-avatar"></div>
                    <div class="saved-account-username"></div>
                </div>
                <button class="saved-account-remove-btn" title="حذف الحساب">
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                        <polyline points="3 6 5 6 21 6"></polyline>
                        <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path>
                        <line x1="10" y1="11" x2="10" y2="17"></line>
                        <line x1="14" y1="11" x2="14" y2="17"></line>
                    </svg>
                </button>
            `;

            item.querySelector('.saved-account-avatar').textContent = firstLetter;
            item.querySelector('.saved-account-username').textContent = acc.username;
            item.addEventListener('click', async (e) => {
                if (e.target.closest('.saved-account-remove-btn')) {
                    return;
                }

                if (this.usernameInput && this.passwordInput) {
                    this.usernameInput.value = acc.username;
                    this.passwordInput.value = '';
                    if (isAndroid() && await available(acc.username)) {
                        if (this.usernameInput.value === acc.username) this.onSavedLogin?.(acc.username);
                    } else {
                        this.passwordInput.focus();
                    }
                }
            });

            // Remove button click
            const removeBtn = item.querySelector('.saved-account-remove-btn');
            removeBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                this.showDeleteConfirmation(acc.username);
            });

            savedAccountsList.appendChild(item);
        });
    }

    /**
     * Shows confirmation popup before deleting account from disk.
     */
    showDeleteConfirmation(username) {
        Dialog.showConfirm(
            'تأكيد الحذف',
            isAndroid()
                ? `هل تريد حذف الحساب "${username}" ودرجاته المحفوظة من هذا الجهاز؟ ستحتاج إلى الاتصال بنظام UMS لتنزيل الدرجات من جديد.`
                : `هل أنت متأكد من رغبتك في حذف الحساب "${username}" من هذا الجهاز؟`,
            'حذف',
            'إلغاء',
            async () => {
                try {
                    await removeAccount(username);
                } catch {
                    alert('تعذر حذف الحساب من التخزين الآمن. حاول مرة أخرى.');
                    return;
                }
                new ScheduleService().removeStudentIdForAccount(username);
                this.render();
            }
        );
    }
}
