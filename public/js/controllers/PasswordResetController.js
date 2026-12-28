import { resetPasswordAPI } from '../api.js';
import { UMS_PASSWORD_REGEX } from '../services/UmsService.js';

/**
 * PasswordResetController - Manages the forced UMS password reset modal (/App/SetPassword),
 * live password policy validation (including preventing reuse of the old password),
 * submission, and server error display.
 */
export class PasswordResetController {
    constructor() {
        this.modal = document.getElementById('password-reset-modal');
        this.form = document.getElementById('password-reset-form');
        this.newPasswordInput = document.getElementById('reset-new-password');
        this.confirmPasswordInput = document.getElementById('reset-confirm-password');
        this.errorBox = document.getElementById('password-reset-error');
        this.successBox = document.getElementById('password-reset-success');
        this.submitBtn = document.getElementById('password-reset-submit-btn');
        this.submitBtnText = this.submitBtn?.querySelector('.btn-text');
        this.submitBtnLoader = this.submitBtn?.querySelector('.btn-loader');
        this.cancelBtn = document.getElementById('password-reset-cancel-btn');

        this.accountBox = document.getElementById('password-reset-account-info');
        this.studentNameRow = document.getElementById('password-reset-student-name-row');
        this.studentNameVal = document.getElementById('password-reset-student-name');
        this.emailRow = document.getElementById('password-reset-email-row');
        this.emailVal = document.getElementById('password-reset-email');

        this.ruleEls = {
            length: document.getElementById('pw-rule-length'),
            lower: document.getElementById('pw-rule-lower'),
            upper: document.getElementById('pw-rule-upper'),
            digit: document.getElementById('pw-rule-digit'),
            special: document.getElementById('pw-rule-special'),
            allowed: document.getElementById('pw-rule-allowed'),
            notOld: document.getElementById('pw-rule-not-old'),
            match: document.getElementById('pw-rule-match')
        };

        this.isOpen = false;
        this.isSubmitting = false;
        this.resetSessionId = null;
        this.resetInfo = null;
        this.username = '';
        this.currentPassword = null;
        this.mode = 'login'; // 'login' | 'dashboard'
        this.onSuccess = null;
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

        if (this.newPasswordInput) {
            this.newPasswordInput.addEventListener('input', () => {
                this.hideMessages();
                this.updateLiveChecklist();
            });
        }

        if (this.confirmPasswordInput) {
            this.confirmPasswordInput.addEventListener('input', () => {
                this.hideMessages();
                this.updateLiveChecklist();
            });
        }

        this._bindPasswordToggle('toggle-reset-new-password-btn', 'reset-new-password');
        this._bindPasswordToggle('toggle-reset-confirm-password-btn', 'reset-confirm-password');
    }

    _bindPasswordToggle(btnId, inputId) {
        const btn = document.getElementById(btnId);
        const input = document.getElementById(inputId);
        if (!btn || !input) return;

        btn.addEventListener('click', () => {
            const isPassword = input.getAttribute('type') === 'password';
            input.setAttribute('type', isPassword ? 'text' : 'password');
            const eyeIcon = btn.querySelector('.eye-open');
            const eyeOffIcon = btn.querySelector('.eye-closed');
            if (eyeIcon && eyeOffIcon) {
                eyeIcon.classList.toggle('hidden', isPassword);
                eyeOffIcon.classList.toggle('hidden', !isPassword);
            }
        });
    }

    /**
     * Opens the forced password reset modal.
     */
    open({
        resetSessionId = null,
        resetInfo = null,
        username = '',
        currentPassword = null,
        mode = 'login',
        onSuccess = null,
        onDismiss = null
    } = {}) {
        if (!this.modal) return;

        this.resetSessionId = resetSessionId || null;
        this.resetInfo = resetInfo || {};
        this.username = username || this.resetInfo.username || '';
        this.currentPassword = currentPassword || null;
        this.mode = mode;
        this.onSuccess = onSuccess;
        this.onDismiss = onDismiss;
        this.isOpen = true;
        this.isSubmitting = false;

        if (this.newPasswordInput) {
            this.newPasswordInput.value = '';
            this.newPasswordInput.setAttribute('type', 'password');
        }
        if (this.confirmPasswordInput) {
            this.confirmPasswordInput.value = '';
            this.confirmPasswordInput.setAttribute('type', 'password');
        }
        this._resetToggleIcons();

        this._renderAccountInfo();
        this.hideMessages();

        if (this.resetInfo.error) {
            this.showError(this.resetInfo.error);
        }

        if (this.cancelBtn) {
            this.cancelBtn.textContent = mode === 'dashboard' ? 'لاحقاً' : 'رجوع';
        }

        if (this.ruleEls.notOld) {
            this.ruleEls.notOld.classList.toggle('hidden', !this.currentPassword);
        }

        this.updateLiveChecklist();
        this.setLoading(false);
        this.modal.classList.remove('hidden');

        setTimeout(() => {
            if (this.newPasswordInput) this.newPasswordInput.focus();
        }, 50);
    }

    close(userDismissed = false) {
        if (!this.modal) return;
        this.currentPassword = null;
        if (this.newPasswordInput) this.newPasswordInput.value = '';
        if (this.confirmPasswordInput) this.confirmPasswordInput.value = '';
        this.modal.classList.add('hidden');
        this.isOpen = false;
        this.isSubmitting = false;

        if (userDismissed && typeof this.onDismiss === 'function') {
            this.onDismiss();
        }
    }

    _resetToggleIcons() {
        ['toggle-reset-new-password-btn', 'toggle-reset-confirm-password-btn'].forEach((id) => {
            const btn = document.getElementById(id);
            if (!btn) return;
            const eyeIcon = btn.querySelector('.eye-open');
            const eyeOffIcon = btn.querySelector('.eye-closed');
            if (eyeIcon) eyeIcon.classList.remove('hidden');
            if (eyeOffIcon) eyeOffIcon.classList.add('hidden');
        });
    }

    _renderAccountInfo() {
        const studentName = (this.resetInfo?.studentName || '').trim();
        const email = (this.resetInfo?.email || '').trim();

        if (!this.accountBox) return;

        if (!studentName && !email) {
            this.accountBox.classList.add('hidden');
            return;
        }

        this.accountBox.classList.remove('hidden');

        if (this.studentNameRow && this.studentNameVal) {
            if (studentName) {
                this.studentNameVal.textContent = studentName;
                this.studentNameRow.classList.remove('hidden');
            } else {
                this.studentNameRow.classList.add('hidden');
            }
        }

        if (this.emailRow && this.emailVal) {
            if (email) {
                this.emailVal.textContent = email;
                this.emailRow.classList.remove('hidden');
            } else {
                this.emailRow.classList.add('hidden');
            }
        }
    }

    _setRuleState(el, state) {
        if (!el) return;
        el.classList.remove('rule-valid', 'rule-invalid', 'rule-neutral');
        el.classList.add(`rule-${state}`);
    }

    updateLiveChecklist() {
        const pw = this.newPasswordInput ? this.newPasswordInput.value : '';
        const confirm = this.confirmPasswordInput ? this.confirmPasswordInput.value : '';

        if (!pw) {
            Object.values(this.ruleEls).forEach((el) => this._setRuleState(el, 'neutral'));
            return;
        }

        this._setRuleState(this.ruleEls.length, pw.length >= 8 ? 'valid' : 'invalid');
        this._setRuleState(this.ruleEls.lower, /[a-z]/.test(pw) ? 'valid' : 'invalid');
        this._setRuleState(this.ruleEls.upper, /[A-Z]/.test(pw) ? 'valid' : 'invalid');
        this._setRuleState(this.ruleEls.digit, /\d/.test(pw) ? 'valid' : 'invalid');
        this._setRuleState(this.ruleEls.special, /[@$#!%*?&]/.test(pw) ? 'valid' : 'invalid');
        this._setRuleState(this.ruleEls.allowed, /^[A-Za-z\d@$#!%*?&]+$/.test(pw) ? 'valid' : 'invalid');

        if (this.currentPassword) {
            this._setRuleState(this.ruleEls.notOld, pw !== this.currentPassword ? 'valid' : 'invalid');
        }

        if (!confirm) {
            this._setRuleState(this.ruleEls.match, 'neutral');
        } else {
            this._setRuleState(this.ruleEls.match, pw === confirm ? 'valid' : 'invalid');
        }
    }

    validateInputs(newPassword, confirmPassword) {
        if (!newPassword) {
            return 'يجب إدخال كلمة المرور الجديدة.';
        }
        if (!confirmPassword) {
            return 'يجب تأكيد كلمة المرور الجديدة.';
        }
        if (newPassword !== confirmPassword) {
            return 'تأكيد كلمة المرور غير مطابق لكلمة المرور الجديدة.';
        }
        if (this.currentPassword && newPassword === this.currentPassword) {
            return 'لا يمكن استخدام كلمة المرور القديمة، يرجى إدخال كلمة مرور جديدة مختلفة.';
        }
        if (newPassword.length < 8) {
            return 'يجب أن تكون كلمة المرور 8 أحرف على الأقل.';
        }
        if (!/^[A-Za-z\d@$#!%*?&]+$/.test(newPassword)) {
            return 'يجب أن تحتوي كلمة المرور على أحرف إنجليزية وأرقام والرموز المسموحة فقط (@ $ # ! % * ? &).';
        }
        if (!UMS_PASSWORD_REGEX.test(newPassword)) {
            return 'يجب أن تحتوي كلمة المرور على 8 أحرف على الأقل تشمل حرفاً صغيراً، وحرفاً كبيراً، ورقماً، ورمزاً مميزاً مثل @ $ # ! % * ? &.';
        }
        return null;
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
        if (this.newPasswordInput) this.newPasswordInput.disabled = loading;
        if (this.confirmPasswordInput) this.confirmPasswordInput.disabled = loading;
        if (this.submitBtnText) this.submitBtnText.classList.toggle('hidden', loading);
        if (this.submitBtnLoader) this.submitBtnLoader.classList.toggle('hidden', !loading);
    }

    async handleSubmit(e) {
        e.preventDefault();
        if (this.isSubmitting) return;

        const newPassword = this.newPasswordInput ? this.newPasswordInput.value : '';
        const confirmPassword = this.confirmPasswordInput ? this.confirmPasswordInput.value : '';

        this.hideMessages();
        const clientError = this.validateInputs(newPassword, confirmPassword);
        if (clientError) {
            this.updateLiveChecklist();
            this.showError(clientError);
            return;
        }

        this.setLoading(true);
        try {
            const result = await resetPasswordAPI({
                resetSessionId: this.resetSessionId,
                newPassword,
                confirmPassword
            });

            if (result && result.success) {
                this.showSuccess('تم تغيير كلمة المرور على نظام UMS بنجاح وتحديثها في التطبيق! تذكر الاحتفاظ بها لاستخدامها على موقع UMS الرسمي.');
                const finalUsername = result.username || this.username;
                const onSuccessCb = this.onSuccess;
                setTimeout(() => {
                    this.close(false);
                    if (typeof onSuccessCb === 'function') {
                        onSuccessCb({
                            token: result.token,
                            username: finalUsername
                        });
                    }
                }, 1400);
            } else {
                if (result?.resetSessionId) {
                    this.resetSessionId = result.resetSessionId;
                }
                if (result?.resetInfo) {
                    this.resetInfo = { ...this.resetInfo, ...result.resetInfo };
                    this._renderAccountInfo();
                }
                this.showError(result?.error || 'فشل تغيير كلمة المرور. يرجى المحاولة مرة أخرى.');
                this.setLoading(false);
            }
        } catch (err) {
            console.error('Password reset submission failed:', err);
            this.showError('تعذر الاتصال بالخادم لتغيير كلمة المرور. يرجى المحاولة لاحقاً.');
            this.setLoading(false);
        }
    }
}
