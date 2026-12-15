import { fetchQuestionnaires, fetchQuestionnaireForm, submitQuestionnaireAPI } from '../api.js';

const getBlockHost = (containerId, hasCachedData) => {
    const parent = document.getElementById(containerId);
    if (!parent) return null;
    if (!hasCachedData) {
        parent.innerHTML = '';
        return parent;
    }
    const hostId = `${containerId}-block-host`;
    let host = document.getElementById(hostId);
    if (!host) {
        host = document.createElement('div');
        host.id = hostId;
        host.style.marginBottom = '24px';
        parent.prepend(host);
    }
    return host;
};

/**
 * Renders the blocked-by-questionnaires state inside a grades/GPA/predictor container,
 * allowing the user to view pending questionnaires from /Questionnaires and solve them inline.
 *
 * @param {string} containerId - Target DOM container ID
 * @param {Array|null} initialQuestionnaires - Pre-fetched list of questionnaires (optional)
 * @param {Object} options - { onAllCompleted: Function, hasCachedData: boolean }
 */
export const renderQuestionnaireBlock = async (containerId, initialQuestionnaires = null, options = {}) => {
    const { onAllCompleted, hasCachedData = false } = options;
    const container = getBlockHost(containerId, hasCachedData);
    if (!container) return;

    const renderListState = async (questionnairesList = null, statusBanner = null) => {
        container.innerHTML = '';

        const wrapper = document.createElement('div');
        wrapper.className = 'questionnaire-block-wrapper';

        // Header / Alert Banner
        const banner = document.createElement('div');
        banner.className = 'questionnaire-alert-card';
        banner.innerHTML = `
            <div class="questionnaire-alert-header">
                <div class="questionnaire-alert-icon">
                    <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                        <path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"></path>
                        <rect x="8" y="2" width="8" height="4" rx="1" ry="1"></rect>
                        <path d="M9 14l2 2 4-4"></path>
                    </svg>
                </div>
                <div class="questionnaire-alert-text">
                    <h3>${hasCachedData ? 'تحديث الدرجات متوقف لحين استكمال الاستبيانات' : 'الدرجات محجوبة لحين استكمال الاستبيانات'}</h3>
                    <p>${hasCachedData
                        ? 'يتم عرض آخر بيانات محفوظة لديك بالأسفل. لتحديث الدرجات الجديدة من نظام UMS الرسمي، يتطلب النظام حل الاستبيانات التالية أولاً.'
                        : 'يتطلب نظام UMS الرسمي حل جميع الاستبيانات التالية أولاً حتى يتم إظهار الدرجات والسجل الأكاديمي.'}</p>
                </div>
            </div>
            <div class="questionnaire-alert-actions">
                <button type="button" class="secondary-btn sm-btn" id="${containerId}-refresh-q-btn">
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                        <polyline points="23 4 23 10 17 10"></polyline>
                        <polyline points="1 20 1 14 7 14"></polyline>
                        <path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15"></path>
                    </svg>
                    تحديث القائمة / التحقق من الدرجات
                </button>
            </div>
        `;
        wrapper.appendChild(banner);

        if (statusBanner) {
            const toast = document.createElement('div');
            toast.className = `questionnaire-status-banner ${statusBanner.type === 'success' ? 'status-success' : 'status-error'}`;
            toast.textContent = statusBanner.message;
            wrapper.appendChild(toast);
        }

        const listContainer = document.createElement('div');
        listContainer.className = 'questionnaire-list-container';
        wrapper.appendChild(listContainer);
        container.appendChild(wrapper);

        const refreshBtn = document.getElementById(`${containerId}-refresh-q-btn`);
        if (refreshBtn) {
            refreshBtn.addEventListener('click', async () => {
                refreshBtn.disabled = true;
                listContainer.innerHTML = `
                    <div class="loader-container" style="padding: 24px 0;">
                        <div class="spinner"></div>
                        <p>جاري التحقق من الاستبيانات المتبقية...</p>
                    </div>
                `;
                try {
                    const res = await fetchQuestionnaires();
                    const json = await res.json();
                    const list = json.data?.questionnaires || [];
                    if (list.length === 0 && typeof onAllCompleted === 'function') {
                        await onAllCompleted();
                        return;
                    }
                    await renderListState(list);
                } catch (err) {
                    await renderListState([], { type: 'error', message: err.message || 'تعذر تحديث قائمة الاستبيانات.' });
                }
            });
        }

        // Fetch questionnaires if not provided
        let items = questionnairesList;
        if (!Array.isArray(items)) {
            listContainer.innerHTML = `
                <div class="loader-container" style="padding: 24px 0;">
                    <div class="spinner"></div>
                    <p>جاري جلب قائمة الاستبيانات المطلوبة...</p>
                </div>
            `;
            try {
                const res = await fetchQuestionnaires();
                const json = await res.json();
                items = json.data?.questionnaires || [];
            } catch (e) {
                items = [];
            }
        }

        if (!items || items.length === 0) {
            listContainer.innerHTML = `
                <div class="subject-card" style="text-align: center; padding: 24px;">
                    <p style="color: var(--text-secondary); margin-bottom: 14px;">لا توجد استبيانات متبقية حالياً. يمكنك الآن إعادة تحميل الدرجات.</p>
                    <button type="button" class="primary-btn" id="${containerId}-reload-grades-btn" style="max-width: 240px; margin: 0 auto;">
                        إظهار الدرجات الآن
                    </button>
                </div>
            `;
            const reloadBtn = document.getElementById(`${containerId}-reload-grades-btn`);
            if (reloadBtn && typeof onAllCompleted === 'function') {
                reloadBtn.addEventListener('click', () => onAllCompleted());
            }
            return;
        }

        listContainer.innerHTML = '';
        const grid = document.createElement('div');
        grid.className = 'questionnaire-cards-grid';

        items.forEach((q) => {
            const card = document.createElement('div');
            card.className = 'subject-card questionnaire-item-card';
            card.innerHTML = `
                <div class="questionnaire-item-top">
                    <span class="term-badge questionnaire-cat-badge">${q.category || 'استبيان'}</span>
                    <h3 class="questionnaire-item-title">${q.title}</h3>
                </div>
                <button type="button" class="primary-btn questionnaire-solve-btn">
                    <span>حل الإستبيان</span>
                </button>
            `;

            const solveBtn = card.querySelector('.questionnaire-solve-btn');
            solveBtn.addEventListener('click', async () => {
                solveBtn.disabled = true;
                solveBtn.innerHTML = `<div class="btn-loader"></div><span>جاري فتح الاستبيان...</span>`;
                try {
                    const res = await fetchQuestionnaireForm(q.url || q.id);
                    const json = await res.json();
                    if (!json.success || !json.data) {
                        throw new Error(json.error || 'تعذر تحميل نموذج الاستبيان.');
                    }
                    renderFormState(json.data, items);
                } catch (err) {
                    solveBtn.disabled = false;
                    solveBtn.innerHTML = `<span>حل الإستبيان</span>`;
                    renderListState(items, { type: 'error', message: err.message || 'حدث خطأ أثناء تحميل الاستبيان.' });
                }
            });

            grid.appendChild(card);
        });

        listContainer.appendChild(grid);
    };

    const renderFormState = (formData, currentList) => {
        container.innerHTML = '';

        // State map: key -> { QuestionId, AnswerType, AnswerText, InstructorId, TAId }
        const answersMap = new Map();
        const sectionSelectedTaId = new Map();
        let selectedTaId = null;
        let isSubmitting = false;
        let wasReady = false;
        let activeHighlightEl = null;
        let highlightTimeout = null;

        // All required items in strict top-to-bottom DOM order
        const orderedRequirements = [];

        const getAnswerKey = (q) => `${q.questionId}_${q.instructorId ?? 'null'}`;

        const setAnswer = (q, answerText, sectionIdx = null) => {
            const key = getAnswerKey(q);
            if (answerText === null || answerText === undefined || (q.inputType === 'textarea' && String(answerText).trim() === '' && !q.mandatory)) {
                answersMap.delete(key);
                return;
            }
            const resolvedTaId = sectionIdx !== null && sectionSelectedTaId.has(sectionIdx)
                ? sectionSelectedTaId.get(sectionIdx)
                : selectedTaId;
            answersMap.set(key, {
                QuestionId: Number(q.questionId),
                AnswerType: Number(q.answerType),
                AnswerText: String(answerText),
                InstructorId: q.instructorId ?? null,
                TAId: q.usesTaDropdown ? resolvedTaId : (q.taId ?? null)
            });
        };

        let updateSubmitButtonState = () => {};

        const wrapper = document.createElement('div');
        wrapper.className = 'questionnaire-form-wrapper';

        // Top Navigation & Title Header
        const headerCard = document.createElement('div');
        headerCard.className = 'subject-card questionnaire-form-header';
        headerCard.innerHTML = `
            <div class="questionnaire-form-nav">
                <button type="button" class="secondary-btn sm-btn" id="${containerId}-back-btn">
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                        <line x1="5" y1="12" x2="19" y2="12"></line>
                        <polyline points="12 5 19 12 12 19"></polyline>
                    </svg>
                    العودة لقائمة الاستبيانات
                </button>
                <span class="term-badge">رقم الاستبيان: #${formData.questionnaireId || ''}</span>
            </div>
            <h2 class="questionnaire-form-title">${formData.title}</h2>
            <input type="hidden" name="__RequestVerificationToken" value="${formData.requestVerificationToken || ''}">
        `;
        wrapper.appendChild(headerCard);

        const backBtn = headerCard.querySelector(`#${containerId}-back-btn`);
        if (backBtn) {
            backBtn.addEventListener('click', () => {
                renderListState(currentList);
            });
        }

        // Keep references to question DOM updaters for one-tap select all
        const sectionElementUpdaters = new Map();
        const questionCardElements = new Map();

        (formData.sections || []).forEach((section, sIdx) => {
            const sectionEl = document.createElement('div');
            sectionEl.className = 'term-section questionnaire-section';

            const sectionHeader = document.createElement('div');
            sectionHeader.className = 'questionnaire-section-header';

            const headerTop = document.createElement('div');
            headerTop.className = 'questionnaire-section-title-row';
            headerTop.innerHTML = `
                <h2>${section.title}</h2>
                <span class="term-badge">${section.questions.length} سؤال</span>
            `;
            sectionHeader.appendChild(headerTop);

            // Check if section has rating questions (بنود التقييم / answerType === 2)
            const ratingQuestions = section.questions.filter(
                (q) => q.answerType === 2 || (q.inputType === 'radio' && q.options.length === 5 && q.options.every((o, i) => o.value === String(i + 1)))
            );

            const ratingValues = ratingQuestions[0]?.options?.map((o) => ({ value: o.value, label: o.label })) || [
                { value: '1', label: '1' },
                { value: '2', label: '2' },
                { value: '3', label: '3' },
                { value: '4', label: '4' },
                { value: '5', label: '5' }
            ];

            let selectAllBarEl = null;

            if (section.isEvaluationSection || ratingQuestions.length > 0) {
                const selectAllBar = document.createElement('div');
                selectAllBar.className = 'questionnaire-select-all-bar';
                selectAllBarEl = selectAllBar;
                selectAllBar.innerHTML = `
                    <div class="select-all-label">
                        <strong>تحديد الكل بنقرة واحدة (${section.title}):</strong>
                        <span>اختر تقييماً لتطبيقه على جميع البنود، ويمكنك تعديل أي بند منفرداً بعد ذلك</span>
                    </div>
                    <div class="select-all-buttons"></div>
                `;

                const btnsContainer = selectAllBar.querySelector('.select-all-buttons');
                const bulkBtns = [];

                ratingValues.forEach((opt) => {
                    const btn = document.createElement('button');
                    btn.type = 'button';
                    btn.className = 'rating-pill-btn bulk-rating-btn';
                    btn.dataset.val = opt.value;
                    btn.textContent = opt.label;

                    btn.addEventListener('click', () => {
                        bulkBtns.forEach((b) => b.classList.remove('active'));
                        btn.classList.add('active');

                        const updaters = sectionElementUpdaters.get(sIdx) || [];
                        updaters.forEach((updateFn) => updateFn(opt.value));
                        updateSubmitButtonState();
                    });

                    bulkBtns.push(btn);
                    btnsContainer.appendChild(btn);
                });

                sectionHeader.appendChild(selectAllBar);
            }

            sectionEl.appendChild(sectionHeader);

            const questionsListEl = document.createElement('div');
            questionsListEl.className = 'questionnaire-questions-list';
            const updatersForSection = [];
            const ratingGroup = {
                sectionIdx: sIdx,
                title: section.title,
                selectAllBarEl,
                instructorBanners: new Map(),
                mandatoryRatingQuestions: []
            };

            // Render TA Select field if section requires selecting a Teaching Assistant
            const taOptionsList = Array.isArray(section.taOptions) && section.taOptions.length > 0
                ? section.taOptions
                : (Array.isArray(formData.taOptions) ? formData.taOptions : []);

            if (section.hasTaSelector && taOptionsList.length > 0) {
                const taCard = document.createElement('div');
                taCard.className = 'subject-card questionnaire-question-card questionnaire-ta-select-card';

                const taNoteHtml = section.taSelectorNote
                    ? `<p class="questionnaire-ta-note">${section.taSelectorNote}</p>`
                    : '';

                taCard.innerHTML = `
                    ${taNoteHtml}
                    <div class="questionnaire-question-title">
                        <span>${section.taSelectorLabel || 'اسم عضو الهيئة المعاونة'}</span>
                        <span class="mandatory-star" title="حقل إجباري">*</span>
                    </div>
                    <div class="questionnaire-question-controls">
                        <select class="questionnaire-select-input" id="${containerId}-ta-select-${sIdx}">
                            <option value="">اختر عضو الهيئة المعاونة...</option>
                            ${taOptionsList.map((opt) => `<option value="${opt.value}">${opt.label}</option>`).join('')}
                        </select>
                    </div>
                `;

                const selectEl = taCard.querySelector('select');
                selectEl.addEventListener('change', (e) => {
                    const val = e.target.value;
                    const parsedVal = val ? (isNaN(Number(val)) ? val : Number(val)) : null;
                    selectedTaId = parsedVal;
                    sectionSelectedTaId.set(sIdx, parsedVal);
                    if (parsedVal) {
                        taCard.classList.remove('questionnaire-question-missing');
                    }

                    // Sync TAId on any already-selected answers for TA questions
                    section.questions.forEach((q) => {
                        if (q.usesTaDropdown) {
                            const key = getAnswerKey(q);
                            const existing = answersMap.get(key);
                            if (existing) {
                                existing.TAId = parsedVal;
                            }
                        }
                    });
                    updateSubmitButtonState();
                });

                orderedRequirements.push({
                    type: 'ta',
                    label: section.taSelectorLabel || 'اسم عضو الهيئة المعاونة',
                    cardEl: taCard,
                    focusEl: selectEl,
                    isFilled: () => Boolean(sectionSelectedTaId.get(sIdx))
                });

                questionsListEl.appendChild(taCard);
            }

            let lastInstructorKey = null;
            const instructorUpdatersMap = new Map();

            section.questions.forEach((q) => {
                const instKey = q.instructorName ? `${q.instructorId ?? ''}_${q.instructorName}` : null;
                if (instKey && instKey !== lastInstructorKey) {
                    lastInstructorKey = instKey;
                    instructorUpdatersMap.set(instKey, []);

                    const instBanner = document.createElement('div');
                    instBanner.className = 'questionnaire-instructor-banner';
                    instBanner.innerHTML = `
                        <div class="instructor-banner-info">
                            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                                <path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"></path>
                                <circle cx="12" cy="7" r="4"></circle>
                            </svg>
                            <strong>${q.instructorName}</strong>
                        </div>
                        <div class="instructor-quick-rate">
                            <span class="instructor-quick-label">تحديد الكل:</span>
                            <div class="select-all-buttons instructor-rate-btns"></div>
                        </div>
                    `;

                    const instBtnsWrap = instBanner.querySelector('.instructor-rate-btns');
                    const instBtns = [];
                    ratingValues.forEach((opt) => {
                        const btn = document.createElement('button');
                        btn.type = 'button';
                        btn.className = 'rating-pill-btn sm-pill-btn';
                        btn.dataset.val = opt.value;
                        btn.textContent = opt.label;
                        btn.addEventListener('click', () => {
                            instBtns.forEach((b) => b.classList.remove('active'));
                            btn.classList.add('active');
                            const list = instructorUpdatersMap.get(instKey) || [];
                            list.forEach((fn) => fn(opt.value));
                            updateSubmitButtonState();
                        });
                        instBtns.push(btn);
                        instBtnsWrap.appendChild(btn);
                    });

                    ratingGroup.instructorBanners.set(instKey, {
                        bannerEl: instBanner,
                        instructorName: q.instructorName
                    });

                    questionsListEl.appendChild(instBanner);
                }

                const qKey = getAnswerKey(q);
                const qCard = document.createElement('div');
                qCard.className = 'subject-card questionnaire-question-card';
                qCard.dataset.questionId = q.questionId;
                qCard.dataset.answerKey = qKey;
                questionCardElements.set(qKey, qCard);

                const qHeader = document.createElement('div');
                qHeader.className = 'questionnaire-question-title';
                qHeader.innerHTML = `
                    <span>${q.text}</span>
                    ${q.mandatory ? '<span class="mandatory-star" title="سؤال إجباري">*</span>' : '<span class="optional-badge">اختياري</span>'}
                `;
                qCard.appendChild(qHeader);

                const controlsWrap = document.createElement('div');
                controlsWrap.className = 'questionnaire-question-controls';

                const isRatingQuestion = q.answerType === 2 || (q.inputType === 'radio' && q.options.length === 5 && q.options.every((o, i) => o.value === String(i + 1)));
                let focusControlEl = null;

                if (q.inputType === 'textarea') {
                    const textarea = document.createElement('textarea');
                    textarea.className = 'questionnaire-textarea';
                    textarea.rows = 3;
                    textarea.placeholder = 'اكتب آراءك أو ملاحظاتك هنا...';
                    focusControlEl = textarea;
                    textarea.addEventListener('input', (e) => {
                        const val = e.target.value;
                        if (q.mandatory && val.trim() === '') {
                            setAnswer(q, null, sIdx);
                        } else {
                            setAnswer(q, val, sIdx);
                            qCard.classList.remove('questionnaire-question-missing');
                        }
                        updateSubmitButtonState();
                    });
                    controlsWrap.appendChild(textarea);
                } else if (q.inputType === 'checkbox') {
                    const selectedSet = new Set();
                    const pillsWrap = document.createElement('div');
                    pillsWrap.className = 'questionnaire-options-pills';

                    q.options.forEach((opt) => {
                        const btn = document.createElement('button');
                        btn.type = 'button';
                        btn.className = 'option-choice-btn';
                        btn.textContent = opt.label;
                        btn.addEventListener('click', () => {
                            if (selectedSet.has(opt.value)) {
                                selectedSet.delete(opt.value);
                                btn.classList.remove('active');
                            } else {
                                selectedSet.add(opt.value);
                                btn.classList.add('active');
                            }
                            if (selectedSet.size === 0) {
                                setAnswer(q, null, sIdx);
                            } else {
                                const joined = Array.from(selectedSet).map((v) => `${v};`).join('');
                                setAnswer(q, joined, sIdx);
                                qCard.classList.remove('questionnaire-question-missing');
                            }
                            updateSubmitButtonState();
                        });
                        pillsWrap.appendChild(btn);
                    });

                    controlsWrap.appendChild(pillsWrap);
                } else if (isRatingQuestion) {
                    const ratingRow = document.createElement('div');
                    ratingRow.className = 'questionnaire-rating-row';
                    const optionButtons = [];

                    q.options.forEach((opt) => {
                        const btn = document.createElement('button');
                        btn.type = 'button';
                        btn.className = 'rating-pill-btn';
                        btn.dataset.val = opt.value;
                        btn.textContent = opt.label;

                        btn.addEventListener('click', () => {
                            optionButtons.forEach((b) => b.classList.remove('active'));
                            btn.classList.add('active');
                            setAnswer(q, opt.value, sIdx);
                            qCard.classList.remove('questionnaire-question-missing');
                            updateSubmitButtonState();
                        });

                        optionButtons.push(btn);
                        ratingRow.appendChild(btn);
                    });

                    const updateQuestionRating = (targetVal) => {
                        const matchingBtn = optionButtons.find((b) => b.dataset.val === String(targetVal));
                        if (matchingBtn) {
                            optionButtons.forEach((b) => b.classList.remove('active'));
                            matchingBtn.classList.add('active');
                            setAnswer(q, String(targetVal), sIdx);
                            qCard.classList.remove('questionnaire-question-missing');
                        }
                    };

                    updatersForSection.push(updateQuestionRating);
                    if (instKey && instructorUpdatersMap.has(instKey)) {
                        instructorUpdatersMap.get(instKey).push(updateQuestionRating);
                    }

                    controlsWrap.appendChild(ratingRow);

                    if (q.note) {
                        const noteEl = document.createElement('div');
                        noteEl.className = 'questionnaire-question-note';
                        noteEl.textContent = q.note;
                        controlsWrap.appendChild(noteEl);
                    }
                } else {
                    // Single-choice radio (e.g. المستوى in البيانات الاساسية)
                    const selectWrap = document.createElement('div');
                    selectWrap.className = 'questionnaire-choice-container';

                    const pillsGrid = document.createElement('div');
                    pillsGrid.className = 'questionnaire-options-pills';
                    const choiceBtns = [];

                    q.options.forEach((opt) => {
                        const btn = document.createElement('button');
                        btn.type = 'button';
                        btn.className = 'option-choice-btn';
                        btn.dataset.val = opt.value;
                        btn.textContent = opt.label;

                        btn.addEventListener('click', () => {
                            choiceBtns.forEach((b) => b.classList.remove('active'));
                            btn.classList.add('active');
                            setAnswer(q, opt.value, sIdx);
                            qCard.classList.remove('questionnaire-question-missing');
                            updateSubmitButtonState();
                        });

                        choiceBtns.push(btn);
                        pillsGrid.appendChild(btn);
                    });

                    selectWrap.appendChild(pillsGrid);
                    controlsWrap.appendChild(selectWrap);
                }

                if (q.mandatory) {
                    if (isRatingQuestion) {
                        const ratingItem = {
                            type: 'rating',
                            label: q.text,
                            key: qKey,
                            q,
                            cardEl: qCard,
                            instKey,
                            ratingGroup,
                            isFilled: () => answersMap.has(qKey)
                        };
                        ratingGroup.mandatoryRatingQuestions.push(ratingItem);
                        orderedRequirements.push(ratingItem);
                    } else {
                        orderedRequirements.push({
                            type: 'question',
                            label: q.text,
                            key: qKey,
                            cardEl: qCard,
                            focusEl: focusControlEl,
                            isFilled: () => answersMap.has(qKey)
                        });
                    }
                }

                qCard.appendChild(controlsWrap);
                questionsListEl.appendChild(qCard);
            });

            sectionElementUpdaters.set(sIdx, updatersForSection);
            sectionEl.appendChild(questionsListEl);
            wrapper.appendChild(sectionEl);
        });

        // Validation / Error Feedback Box
        const feedbackBox = document.createElement('div');
        feedbackBox.className = 'questionnaire-feedback-box hidden';
        wrapper.appendChild(feedbackBox);

        // Floating Sticky Submit Footer (always visible at bottom)
        const footerCard = document.createElement('div');
        footerCard.className = 'questionnaire-submit-footer questionnaire-floating-footer';
        footerCard.innerHTML = `
            <div class="questionnaire-floating-inner">
                <div class="questionnaire-floating-status" id="${containerId}-submit-status"></div>
                <button type="button" class="primary-btn questionnaire-floating-submit-btn is-disabled" id="${containerId}-submit-q-btn" aria-disabled="true">
                    <span>إرسال الاستبيان (Submit)</span>
                </button>
            </div>
        `;
        wrapper.appendChild(footerCard);

        const submitBtn = footerCard.querySelector(`#${containerId}-submit-q-btn`);
        const submitStatusEl = footerCard.querySelector(`#${containerId}-submit-status`);

        const getValidationState = () => {
            const missingItems = orderedRequirements.filter((item) => !item.isFilled());
            const totalMissingCount = missingItems.length;

            let nextTarget = null;
            if (totalMissingCount > 0) {
                const first = missingItems[0];

                if (first.type === 'rating') {
                    const group = first.ratingGroup;
                    const answeredInGroup = group.mandatoryRatingQuestions.filter((item) => item.isFilled()).length;
                    const instInfo = first.instKey ? group.instructorBanners.get(first.instKey) : null;

                    // If some ratings in this section are already answered and there is a per-instructor
                    // select-all banner for this missing question, jump to that instructor's banner so we
                    // don't overwrite other instructors' ratings; otherwise jump to the section select-all bar.
                    if (answeredInGroup > 0 && instInfo && instInfo.bannerEl) {
                        nextTarget = {
                            el: instInfo.bannerEl,
                            focusEl: null,
                            markCardEl: null,
                            hint: `اختر تقييم "${instInfo.instructorName}" من تحديد الكل`
                        };
                    } else if (group.selectAllBarEl) {
                        nextTarget = {
                            el: group.selectAllBarEl,
                            focusEl: null,
                            markCardEl: null,
                            hint: `اختر تقييم "${group.title}" من تحديد الكل بنقرة واحدة`
                        };
                    } else {
                        nextTarget = {
                            el: first.cardEl,
                            focusEl: null,
                            markCardEl: first.cardEl,
                            hint: `مطلوب: ${first.label}`
                        };
                    }
                } else {
                    nextTarget = {
                        el: first.cardEl,
                        focusEl: first.focusEl || null,
                        markCardEl: first.cardEl,
                        hint: `مطلوب: ${first.label}`
                    };
                }
            }

            return {
                isReady: totalMissingCount === 0,
                totalMissingCount,
                missingItems,
                nextTarget
            };
        };

        const highlightAndScrollTo = (el, focusEl = null) => {
            if (!el) return;
            if (activeHighlightEl) {
                activeHighlightEl.classList.remove('questionnaire-scroll-highlight');
            }
            if (highlightTimeout) {
                clearTimeout(highlightTimeout);
            }

            el.scrollIntoView({ behavior: 'smooth', block: 'center' });
            // Restart animation if clicking the same target repeatedly
            void el.offsetWidth;
            el.classList.add('questionnaire-scroll-highlight');
            activeHighlightEl = el;

            if (focusEl && typeof focusEl.focus === 'function') {
                setTimeout(() => {
                    try {
                        focusEl.focus({ preventScroll: true });
                    } catch (e) {
                        // Ignore focus errors
                    }
                }, 350);
            }

            highlightTimeout = setTimeout(() => {
                if (activeHighlightEl) {
                    activeHighlightEl.classList.remove('questionnaire-scroll-highlight');
                    activeHighlightEl = null;
                }
            }, 2200);
        };

        updateSubmitButtonState = (customHint = null) => {
            if (isSubmitting) return;
            const state = getValidationState();

            if (state.isReady) {
                submitBtn.classList.remove('is-disabled');
                submitBtn.classList.add('is-ready');
                submitBtn.setAttribute('aria-disabled', 'false');
                submitBtn.innerHTML = `
                    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
                        <polyline points="20 6 9 17 4 12"></polyline>
                    </svg>
                    <span>إرسال الاستبيان (Submit)</span>
                `;
                if (submitStatusEl) {
                    submitStatusEl.className = 'questionnaire-floating-status status-ready';
                    submitStatusEl.textContent = 'جميع المطلوب مكتمل — جاهز للإرسال';
                }
                if (!wasReady) {
                    feedbackBox.classList.add('hidden');
                    submitBtn.classList.remove('just-enabled');
                    void submitBtn.offsetWidth;
                    submitBtn.classList.add('just-enabled');
                }
            } else {
                submitBtn.classList.add('is-disabled');
                submitBtn.classList.remove('is-ready', 'just-enabled');
                submitBtn.setAttribute('aria-disabled', 'true');
                submitBtn.innerHTML = `
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                        <circle cx="12" cy="12" r="10"></circle>
                        <line x1="12" y1="8" x2="12" y2="12"></line>
                        <line x1="12" y1="16" x2="12.01" y2="16"></line>
                    </svg>
                    <span>إرسال الاستبيان (متبقي ${state.totalMissingCount})</span>
                `;
                if (submitStatusEl) {
                    submitStatusEl.className = 'questionnaire-floating-status status-pending';
                    submitStatusEl.textContent = customHint || 'اضغط على الزر للانتقال إلى الحقل المطلوب التالي';
                }
            }

            wasReady = state.isReady;
        };

        submitBtn.addEventListener('click', async () => {
            if (isSubmitting) return;
            feedbackBox.classList.add('hidden');

            const state = getValidationState();
            if (!state.isReady) {
                if (state.nextTarget) {
                    if (state.nextTarget.markCardEl) {
                        state.nextTarget.markCardEl.classList.add('questionnaire-question-missing');
                    }
                    highlightAndScrollTo(state.nextTarget.el, state.nextTarget.focusEl);
                    updateSubmitButtonState(state.nextTarget.hint);
                }
                return;
            }

            const answersList = Array.from(answersMap.values());

            isSubmitting = true;
            submitBtn.disabled = true;
            submitBtn.classList.remove('is-ready', 'just-enabled');
            submitBtn.innerHTML = `<div class="btn-loader"></div><span>جاري إرسال الاستبيان...</span>`;
            if (submitStatusEl) {
                submitStatusEl.className = 'questionnaire-floating-status status-ready';
                submitStatusEl.textContent = 'جاري حفظ وإرسال إجاباتك...';
            }

            try {
                const payload = {
                    answersList,
                    questionnaireId: formData.questionnaireId,
                    courseId: formData.courseId ?? 0,
                    academicAdvisorId: formData.academicAdvisorId ?? null,
                    requestVerificationToken: formData.requestVerificationToken
                };

                const res = await submitQuestionnaireAPI(payload);
                const json = await res.json();

                if (!json.success) {
                    throw new Error(json.error || 'فشل في حفظ إجابات الاستبيان. يرجى المحاولة مرة أخرى.');
                }

                // Refresh questionnaires list to see if more remain
                const listRes = await fetchQuestionnaires();
                const listJson = await listRes.json();
                const remaining = listJson.data?.questionnaires || [];

                if (remaining.length === 0 && typeof onAllCompleted === 'function') {
                    await onAllCompleted();
                } else {
                    await renderListState(remaining, {
                        type: 'success',
                        message: 'تم إرسال الاستبيان بنجاح!'
                    });
                }
            } catch (err) {
                isSubmitting = false;
                submitBtn.disabled = false;
                updateSubmitButtonState();
                feedbackBox.className = 'questionnaire-feedback-box status-error';
                feedbackBox.textContent = err.message || 'حدث خطأ أثناء إرسال الاستبيان.';
                feedbackBox.classList.remove('hidden');
            }
        });

        updateSubmitButtonState();
        container.appendChild(wrapper);
        wrapper.scrollIntoView({ behavior: 'smooth', block: 'start' });
    };

    await renderListState(initialQuestionnaires);
};

/**
 * Renders the blocked-by-payment state inside a grades/GPA/predictor container,
 * informing the student why grades are blocked and providing a direct link to the official UMS payment page.
 *
 * @param {string} containerId - Target DOM container ID
 * @param {string} paymentUrl - Official UMS payment URL
 * @param {Object} options - { onRetry: Function }
 */
export const renderPaymentBlock = (containerId, paymentUrl = 'https://ums.asu.edu.eg/Home/Payment', options = {}) => {
    const { onRetry, hasCachedData = false } = options;
    const container = getBlockHost(containerId, hasCachedData);
    if (!container) return;

    const targetUrl = paymentUrl || 'https://ums.asu.edu.eg/Home/Payment';

    container.innerHTML = '';

    const wrapper = document.createElement('div');
    wrapper.className = 'questionnaire-block-wrapper';

    const banner = document.createElement('div');
    banner.className = 'questionnaire-alert-card';
    banner.innerHTML = `
        <div class="questionnaire-alert-header">
            <div class="questionnaire-alert-icon">
                <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                    <rect x="1" y="4" width="22" height="16" rx="2" ry="2"></rect>
                    <line x1="1" y1="10" x2="23" y2="10"></line>
                </svg>
            </div>
            <div class="questionnaire-alert-text">
                <h3>${hasCachedData ? 'تحديث الدرجات متوقف لوجود مصاريف غير مسددة' : 'الدرجات محجوبة لوجود مصاريف غير مسددة'}</h3>
                <p>${hasCachedData
                    ? 'يتم عرض آخر بيانات محفوظة لديك بالأسفل. لتحديث الدرجات الجديدة من نظام UMS الرسمي، لديك مصاريف غير مسددة؛ يرجى التوجه إلى صفحة المدفوعات في الموقع الرسمي لسداد المبلغ، أو التوجه إلى شئون الطلاب لمزيد من المعلومات.'
                    : 'لديك مصاريف غير مسددة في نظام UMS الرسمي تمنع إظهار الدرجات والسجل الأكاديمي. يرجى التوجه إلى صفحة المدفوعات في الموقع الرسمي لسداد المبلغ، أو التوجه إلى شئون الطلاب لمزيد من المعلومات.'}</p>
            </div>
        </div>
        <div class="questionnaire-alert-actions" style="gap: 10px; flex-wrap: wrap;">
            <a href="${targetUrl}" target="_blank" rel="noopener noreferrer" class="primary-btn sm-btn" style="text-decoration: none; display: inline-flex; align-items: center; gap: 8px; width: auto; padding: 10px 18px;">
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                    <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"></path>
                    <polyline points="15 3 21 3 21 9"></polyline>
                    <line x1="10" y1="14" x2="21" y2="3"></line>
                </svg>
                <span>الذهاب لصفحة الدفع (UMS الرسمي)</span>
            </a>
            <button type="button" class="secondary-btn sm-btn" id="${containerId}-retry-payment-btn">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                    <polyline points="23 4 23 10 17 10"></polyline>
                    <polyline points="1 20 1 14 7 14"></polyline>
                    <path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15"></path>
                </svg>
                إعادة التحقق من الدرجات
            </button>
        </div>
    `;

    wrapper.appendChild(banner);
    container.appendChild(wrapper);

    const retryBtn = document.getElementById(`${containerId}-retry-payment-btn`);
    if (retryBtn && typeof onRetry === 'function') {
        retryBtn.addEventListener('click', async () => {
            retryBtn.disabled = true;
            await onRetry();
        });
    }
};

/**
 * Renders the forced-password-reset block banner inside a grades/GPA/predictor container,
 * preserving any cached data below and giving the user a button to open the reset modal.
 */
export const renderPasswordResetBlock = (containerId, options = {}) => {
    const { onOpenReset, hasCachedData = false } = options;
    const container = getBlockHost(containerId, hasCachedData);
    if (!container) return;

    container.innerHTML = '';

    const wrapper = document.createElement('div');
    wrapper.className = 'questionnaire-block-wrapper';

    const banner = document.createElement('div');
    banner.className = 'questionnaire-alert-card';
    banner.innerHTML = `
        <div class="questionnaire-alert-header">
            <div class="questionnaire-alert-icon">
                <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                    <rect x="3" y="11" width="18" height="11" rx="2" ry="2"></rect>
                    <path d="M7 11V7a5 5 0 0 1 10 0v4"></path>
                </svg>
            </div>
            <div class="questionnaire-alert-text">
                <h3>${hasCachedData ? 'تحديث البيانات متوقف (موقع UMS يطلب تغيير كلمة المرور)' : 'موقع UMS الرسمي يفرض إعادة تعيين كلمة المرور'}</h3>
                <p>${hasCachedData
                    ? 'يتم عرض آخر بيانات محفوظة لديك بالأسفل. نظام الجامعة الرسمي (UMS) — وليس هذا التطبيق — هو من يفرض تغيير كلمة مرور حسابك حالياً قبل السماح بتحديث الدرجات. يمكنك تغييرها من هنا، وتأكد من حفظ كلمة المرور الجديدة لاستخدامها على موقع UMS الرسمي.'
                    : 'نظام الجامعة الرسمي (UMS) — وليس هذا التطبيق — هو من يفرض حالياً تغيير كلمة مرور حسابك قبل إظهار الدرجات والسجل الأكاديمي. يمكنك تغييرها مباشرة من هنا، وتأكد من حفظ كلمة المرور الجديدة لديك لاستخدامها على موقع UMS الرسمي.'}</p>
            </div>
        </div>
        <div class="questionnaire-alert-actions" style="gap: 10px; flex-wrap: wrap;">
            <button type="button" class="primary-btn sm-btn" id="${containerId}-open-pw-reset-btn" style="width: auto; padding: 10px 18px;">
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                    <path d="M21 2l-2 2m-7.61 7.61a5.5 5.5 0 1 1-7.778 7.778 5.5 5.5 0 0 1 7.777-7.777zm0 0L15.5 7.5m0 0l3 3L22 7l-3-3m-3.5 3.5L19 4"></path>
                </svg>
                <span>إعادة تعيين كلمة المرور الآن</span>
            </button>
        </div>
    `;

    wrapper.appendChild(banner);
    container.appendChild(wrapper);

    const openBtn = document.getElementById(`${containerId}-open-pw-reset-btn`);
    if (openBtn && typeof onOpenReset === 'function') {
        openBtn.addEventListener('click', () => onOpenReset());
    }
};

/**
 * Renders the credentials-changed banner inside a grades/GPA/predictor container
 * when the student changed their password on the official UMS site.
 * Preserves cached data below and lets the student update their password inline.
 */
export const renderCredentialsChangedBlock = (containerId, options = {}) => {
    const { onOpenUpdate, hasCachedData = false } = options;
    const container = getBlockHost(containerId, hasCachedData);
    if (!container) return;

    container.innerHTML = '';

    const wrapper = document.createElement('div');
    wrapper.className = 'questionnaire-block-wrapper';

    const banner = document.createElement('div');
    banner.className = 'questionnaire-alert-card';
    banner.innerHTML = `
        <div class="questionnaire-alert-header">
            <div class="questionnaire-alert-icon">
                <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                    <path d="M21 2l-2 2m-7.61 7.61a5.5 5.5 0 1 1-7.778 7.778 5.5 5.5 0 0 1 7.777-7.777zm0 0L15.5 7.5m0 0l3 3L22 7l-3-3m-3.5 3.5L19 4"></path>
                </svg>
            </div>
            <div class="questionnaire-alert-text">
                <h3>${hasCachedData ? 'تحديث البيانات متوقف (تغيّرت كلمة المرور في UMS)' : 'تغيّرت كلمة مرور حسابك في نظام UMS'}</h3>
                <p>${hasCachedData
                    ? 'يتم عرض آخر بيانات محفوظة لديك بالأسفل. يبدو أنك قمت بتغيير كلمة المرور على موقع UMS الرسمي — أدخل كلمة المرور الجديدة لتحديث بياناتك دون فقدان درجاتك المحفوظة.'
                    : 'يبدو أن كلمة مرور حسابك في نظام UMS الرسمي قد تغيّرت. يرجى إدخال كلمة المرور الجديدة للمتابعة.'}</p>
            </div>
        </div>
        <div class="questionnaire-alert-actions" style="gap: 10px; flex-wrap: wrap;">
            <button type="button" class="primary-btn sm-btn" id="${containerId}-open-update-creds-btn" style="width: auto; padding: 10px 18px;">
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                    <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"></path>
                </svg>
                <span>تحديث كلمة المرور الآن</span>
            </button>
        </div>
    `;

    wrapper.appendChild(banner);
    container.appendChild(wrapper);

    const openBtn = document.getElementById(`${containerId}-open-update-creds-btn`);
    if (openBtn && typeof onOpenUpdate === 'function') {
        openBtn.addEventListener('click', () => onOpenUpdate());
    }
};

/**
 * Removes any prepended block host banner from a container without touching cached grades below.
 */
export const clearBlockBanner = (containerId) => {
    const host = document.getElementById(`${containerId}-block-host`);
    if (host) {
        host.remove();
    }
};
