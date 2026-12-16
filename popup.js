// Popup script for configuration
const DEFAULT_GEMINI_MODEL = 'gemini-3.5-flash-lite';

document.addEventListener('DOMContentLoaded', async () => {
  const openAiApiKeyInput = document.getElementById('openAiApiKey');
  const geminiApiKeyInput = document.getElementById('geminiApiKey');
  const geminiModelSelect = document.getElementById('geminiModel');
  const autoSolveApiCheckbox = document.getElementById('autoSolveApi');
  const quizPaceSelect = document.getElementById('quizPace');
  const walkClickResourcesCheckbox = document.getElementById('walkClickResources');
  const walkAiProviderSelect = document.getElementById('walkAiProvider');
  const walkAnswerSurveysCheckbox = document.getElementById('walkAnswerSurveys');
  const walkSolveQuizzesCheckbox = document.getElementById('walkSolveQuizzes');
  const walkSubmitQuizzesCheckbox = document.getElementById('walkSubmitQuizzes');
  const saveBtn = document.getElementById('saveBtn');
  const statusDiv = document.getElementById('status');
  const testOpenAiBtn = document.getElementById('testOpenAi');
  const testGeminiBtn = document.getElementById('testGemini');
  const openAiStatus = document.getElementById('openAiStatus');
  const geminiStatus = document.getElementById('geminiStatus');

  const versionEl = document.getElementById('version');
  if (versionEl) versionEl.textContent = `v${chrome.runtime.getManifest().version}`;

  // Load saved settings
  const settings = await chrome.storage.sync.get([
    'openAiApiKey',
    'geminiApiKey',
    'geminiModel',
    'autoSolveApi',
    'quizPace',
    'walkClickResources',
    'walkAiProvider',
    'walkAnswerSurveys',
    'walkSolveQuizzes',
    'walkSubmitQuizzes',
  ]);

  if (settings.openAiApiKey) {
    openAiApiKeyInput.value = settings.openAiApiKey;
  }

  if (settings.geminiApiKey) {
    geminiApiKeyInput.value = settings.geminiApiKey;
  }

  const savedModel = settings.geminiModel || DEFAULT_GEMINI_MODEL;
  if ([...geminiModelSelect.options].some((opt) => opt.value === savedModel)) {
    geminiModelSelect.value = savedModel;
  } else {
    geminiModelSelect.value = DEFAULT_GEMINI_MODEL;
  }

  autoSolveApiCheckbox.checked = Boolean(settings.autoSolveApi);
  const savedPace = settings.quizPace || 'fast';
  quizPaceSelect.value = [...quizPaceSelect.options].some((opt) => opt.value === savedPace) ? savedPace : 'fast';
  walkClickResourcesCheckbox.checked = Boolean(settings.walkClickResources);
  const savedWalkAi = settings.walkAiProvider || 'auto';
  walkAiProviderSelect.value = [...walkAiProviderSelect.options].some((opt) => opt.value === savedWalkAi)
    ? savedWalkAi
    : 'auto';
  walkAnswerSurveysCheckbox.checked = Boolean(settings.walkAnswerSurveys);
  walkSolveQuizzesCheckbox.checked = settings.walkSolveQuizzes !== false;
  walkSubmitQuizzesCheckbox.checked = Boolean(settings.walkSubmitQuizzes);

  // Save settings
  saveBtn.addEventListener('click', async () => {
    const openAiApiKey = openAiApiKeyInput.value.trim();
    const geminiApiKey = geminiApiKeyInput.value.trim();
    const geminiModel = geminiModelSelect.value || DEFAULT_GEMINI_MODEL;
    const autoSolveApi = autoSolveApiCheckbox.checked;
    const quizPace = quizPaceSelect.value || 'fast';
    const walkClickResources = walkClickResourcesCheckbox.checked;
    const walkAiProvider = walkAiProviderSelect.value || 'auto';
    const walkAnswerSurveys = walkAnswerSurveysCheckbox.checked;
    const walkSolveQuizzes = walkSolveQuizzesCheckbox.checked;
    const walkSubmitQuizzes = walkSubmitQuizzesCheckbox.checked;

    try {
      await chrome.storage.sync.set({
        openAiApiKey,
        geminiApiKey,
        geminiModel,
        autoSolveApi,
        quizPace,
        walkClickResources,
        walkAiProvider,
        walkAnswerSurveys,
        walkSolveQuizzes,
        walkSubmitQuizzes,
      });

      showStatus('Settings saved.', 'success');
    } catch (error) {
      showStatus('Error saving settings: ' + error.message, 'error');
    }
  });

  // Test OpenAI API key
  testOpenAiBtn.addEventListener('click', async () => {
    const key = openAiApiKeyInput.value.trim();
    if (!key) {
      showTestStatus(openAiStatus, false, 'Enter a key first');
      return;
    }

    setTesting(testOpenAiBtn, true);
    try {
      const response = await fetch('https://api.openai.com/v1/models', {
        headers: { 'Authorization': `Bearer ${key}` }
      });

      if (response.ok) {
        showTestStatus(openAiStatus, true, 'Valid');
      } else {
        const data = await response.json().catch(() => ({}));
        showTestStatus(openAiStatus, false, data.error?.message || 'Invalid key');
      }
    } catch (error) {
      showTestStatus(openAiStatus, false, 'Network error');
    } finally {
      setTesting(testOpenAiBtn, false);
    }
  });

  // Test Gemini API key and selected model
  testGeminiBtn.addEventListener('click', async () => {
    const key = geminiApiKeyInput.value.trim();
    if (!key) {
      showTestStatus(geminiStatus, false, 'Enter a key first');
      return;
    }

    const selectedModel = geminiModelSelect.value || DEFAULT_GEMINI_MODEL;
    setTesting(testGeminiBtn, true);
    try {
      const response = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(selectedModel)}`,
        {
          headers: { 'x-goog-api-key': key }
        }
      );

      if (response.ok) {
        showTestStatus(geminiStatus, true, 'Valid');
      } else {
        const data = await response.json().catch(() => ({}));
        showTestStatus(geminiStatus, false, data.error?.message || 'Invalid key or model');
      }
    } catch (error) {
      showTestStatus(geminiStatus, false, 'Network error');
    } finally {
      setTesting(testGeminiBtn, false);
    }
  });

  function setTesting(button, isTesting) {
    button.disabled = isTesting;
    button.textContent = isTesting ? '...' : 'Test';
  }

  function showTestStatus(el, ok, message) {
    el.textContent = ok ? '✓ ' + message : '✗ ' + message;
    el.className = 'test-status show ' + (ok ? 'ok' : 'fail');

    clearTimeout(el._hideTimeout);
    el._hideTimeout = setTimeout(() => {
      el.classList.remove('show');
    }, 4000);
  }

  function showStatus(message, type) {
    statusDiv.textContent = message;
    statusDiv.className = 'status ' + type;
    statusDiv.style.display = 'flex';

    if (type === 'success') {
      setTimeout(() => {
        statusDiv.style.display = 'none';
      }, 3000);
    }
  }
});
