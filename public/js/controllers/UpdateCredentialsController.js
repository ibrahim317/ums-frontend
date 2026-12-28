import { loginAPI } from '../api.js';

/**
 * UpdateCredentialsController - Handles re-authenticating with a new password
 * when the student changed their password externally on the official UMS website,
 * without logging them out or wiping cached grades.
 */
export class UpdateCredentialsController {
    constructor() {
        this.modal = document.getElementById('update-credentials-modal');
        this.titleEl = this.modal?.querySelector('.password-reset-header h3');
        this.subtitleEl = this.modal?.querySelector('.password-reset-header p');
        this.defaultTitle = this.titleEl?.textContent || 'تحديث كلمة المرور';
        this.defaultSubtitleHtml = this.subtitleEl?.innerHTML || '';
        this.form = document.getElementById('update-credentials-form');
        this.usernameInput = document.getElementById('update-creds-username');
        this.passwordInput = document.getElementById('update-creds-password');
        this.errorBox = document.getElementById('update-creds-error');
        this.successBox = document.getElementById('update-creds-success');
        this.submitBtn = document.getElementById('update-creds-submit-btn');
        this.submitBtnText = this.submitBtn?.querySelector('.btn-text');
        this.submitBtnLoader = this.submitBtn?.querySelector('.btn-loader');
        this.cancelBtn = document.getElementById('update-creds-cancel-btn');

        this.isOpen = false;
        this.isSubmitting = false;
        this.previousUsername = '';
        this.onSuccess = null;
        this.onPasswordResetRequired = null;
        this.onDismiss = null;
    }

    init() {
        if (this.form) {
            this.form.addEventListener('submit', (e) => this.handleSubmit(e));
        }
        if (this.cancelBtn) {
            this.cancelBtn.addEventListener('click', () => {
                if (this.isSubmitting) return;
                this.close(true);
            });
        }
        if (this.passwordInput) {
            this.passwordInput.addEventListener('input', () => this.hideMessages());
        }

        const toggleBtn = document.getElementById('toggle-update-creds-password-btn');
        if (toggleBtn && this.passwordInput) {
            toggleBtn.addEventListener('click', () => {
                const isPassword = this.passwordInput.getAttribute('type') === 'password';
                this.passwordInput.setAttribute('type', isPassword ? 'text' : 'password');
                const eyeOpen = toggleBtn.querySelector('.eye-open');
                const eyeClosed = toggleBtn.querySelector('.eye-closed');
                if (eyeOpen && eyeClosed) {
                    eyeOpen.classList.toggle('hidden', isPassword);
                    eyeClosed.classList.toggle('hidden', !isPassword);
                }
            });
        }
    }

    open({
        username = '',
        allowUsernameEdit = false,
        title = null,
        subtitle = null,
        onSuccess = null,
        onPasswordResetRequired = null,
        onDismiss = null
    } = {}) {
        if (!this.modal) return;
        this.previousUsername = username || '';
        this.onSuccess = onSuccess;
        this.onPasswordResetRequired = onPasswordResetRequired;
        this.onDismiss = onDismiss;
        this.isOpen = true;
        this.isSubmitting = false;

        if (this.titleEl) {
            this.titleEl.textContent = title || this.defaultTitle;
        }
        if (this.subtitleEl) {
            this.subtitleEl.innerHTML = subtitle || this.defaultSubtitleHtml;
        }

        if (this.usernameInput) {
            this.usernameInput.value = username || '';
            this.usernameInput.readOnly = Boolean(username) && !allowUsernameEdit;
        }
        if (this.passwordInput) {
            this.passwordInput.value = '';
            this.passwordInput.setAttribute('type', 'password');
        }
        const toggleBtn = document.getElementById('toggle-update-creds-password-btn');
        if (toggleBtn) {
            toggleBtn.querySelector('.eye-open')?.classList.remove('hidden');
            toggleBtn.querySelector('.eye-closed')?.classList.add('hidden');
        }

        this.hideMessages();
        this.setLoading(false);
        this.modal.classList.remove('hidden');

        setTimeout(() => {
            if (username && !allowUsernameEdit && this.passwordInput) {
                this.passwordInput.focus();
            } else if (this.usernameInput) {
                this.usernameInput.focus();
            }
        }, 50);
    }

    close(userDismissed = false) {
        if (!this.modal) return;
        if (this.passwordInput) this.passwordInput.value = '';
        this.modal.classList.add('hidden');
        this.isOpen = false;
        this.isSubmitting = false;
        if (userDismissed && typeof this.onDismiss === 'function') {
            this.onDismiss();
        }
    }

    hideMessages() {
        if (this.errorBox) this.errorBox.classList.add('hidden');
        if (this.successBox) this.successBox.classList.add('hidden');
    }

    showError(msg) {
        if (this.successBox) this.successBox.classList.add('hidden');
        if (this.errorBox) {
            this.errorBox.textContent = msg;
            this.errorBox.classList.remove('hidden');
        }
    }

    showSuccess(msg) {
        if (this.errorBox) this.errorBox.classList.add('hidden');
        if (this.successBox) {
            this.successBox.textContent = msg;
            this.successBox.classList.remove('hidden');
        }
    }

    setLoading(loading) {
        this.isSubmitting = loading;
        if (this.submitBtn) this.submitBtn.disabled = loading;
        if (this.cancelBtn) this.cancelBtn.disabled = loading;
        if (this.passwordInput) this.passwordInput.disabled = loading;
        if (this.usernameInput && !this.usernameInput.readOnly) this.usernameInput.disabled = loading;
        if (this.submitBtnText) this.submitBtnText.classList.toggle('hidden', loading);
        if (this.submitBtnLoader) this.submitBtnLoader.classList.toggle('hidden', !loading);
    }

    async handleSubmit(e) {
        e.preventDefault();
        if (this.isSubmitting) return;

        const username = (this.usernameInput?.value || '').trim();
        const password = this.passwordInput?.value || '';

        this.hideMessages();
        if (!username || !password) {
            this.showError('يرجى إدخال اسم المستخدم وكلمة المرور الجديدة.');
            return;
        }

        this.setLoading(true);
        try {
            // Strictly verify online with UMS (never accept offline login when updating credentials)
            const data = await loginAPI(username, password, { allowOffline: false });
            if (data && data.success) {
                this.showSuccess('تم التحقق من بيانات الدخول وتحديث الحساب بنجاح!');
                const onSuccessCb = this.onSuccess;
                const previousUsername = this.previousUsername;
                setTimeout(() => {
                    this.close(false);
                    if (typeof onSuccessCb === 'function') {
                        onSuccessCb({ token: data.token, username: data.username || username, previousUsername });
                    }
                }, 700);
            } else if (data && data.passwordResetRequired) {
                const onResetCb = this.onPasswordResetRequired;
                this.close(false);
                if (typeof onResetCb === 'function') {
                    onResetCb({ ...data, username });
                }
            } else if (data && data.umsOffline) {
                this.showError(data.error || 'نظام UMS الرسمي متوقف حالياً ولا يستجيب. يرجى المحاولة لاحقاً.');
                this.setLoading(false);
            } else {
                this.showError(data?.error || 'كلمة المرور غير صحيحة أو نظام UMS غير متاح حالياً.');
                this.setLoading(false);
            }
        } catch (err) {
            console.error('Update credentials failed:', err);
            this.showError('تعذر الاتصال بالخادم. يرجى المحاولة لاحقاً.');
            this.setLoading(false);
        }
    }
}
