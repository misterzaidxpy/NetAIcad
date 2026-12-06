const test = require('node:test');
const assert = require('node:assert/strict');
const {
  buildPrompt,
  parseAnswerLetters,
  buildMatchingPrompt,
  parseMatchingAnswer,
  detectRequiredAnswers,
  parseQuestionLabelText,
  parseQuizProgressText,
  parseOutlineModuleNumber,
  matchesModuleHeading,
  isOutlineTopicLockedText,
  parseOutlineTopicText,
  isLabOrPracticeName,
  isGradedSectionName,
  isSurveyOrFinalExamName,
  isSubmitButtonText,
  isExcludedRevealButtonText,
  isNotSelectedDropdownText,
  extractGeminiResponseText,
  isQuizSubmissionScreenText,
  buildGeminiContentParts,
  buildOpenAiUserContent,
} = require('../shared.js');

test('buildPrompt formats a single-answer question with lettered options', () => {
  const prompt = buildPrompt('What is 2+2?', ['3', '4', '5'], false, 1);
  assert.match(prompt, /A\. 3/);
  assert.match(prompt, /B\. 4/);
  assert.match(prompt, /C\. 5/);
  assert.match(prompt, /Answer with only ONE letter:$/);
});

test('buildPrompt formats a multiple-answer question requiring N letters', () => {
  const prompt = buildPrompt('Pick two', ['a', 'b', 'c', 'd'], true, 2);
  assert.match(prompt, /EXACTLY 2 correct answer/);
  assert.match(prompt, /Answer with EXACTLY 2 letter\(s\) separated by commas:$/);
});

test('parseAnswerLetters extracts a single letter for single-answer questions', () => {
  const result = parseAnswerLetters('B', ['x', 'y', 'z'], false, 1);
  assert.equal(result, 1);
});

test('parseAnswerLetters extracts a single letter even with extra text around it', () => {
  const result = parseAnswerLetters('Letter C', ['x', 'y', 'z'], false, 1);
  assert.equal(result, 2);
});

test('parseAnswerLetters extracts multiple letters for multiple-answer questions', () => {
  const result = parseAnswerLetters('A,C', ['w', 'x', 'y', 'z'], true, 2);
  assert.deepEqual(result, [0, 2]);
});

test('parseAnswerLetters trims extra letters down to requiredAnswers', () => {
  const result = parseAnswerLetters('A,B,C', ['w', 'x', 'y', 'z'], true, 2);
  assert.deepEqual(result, [0, 1]);
});

test('parseAnswerLetters throws on a response with no valid letters', () => {
  assert.throws(() => parseAnswerLetters('42', ['x', 'y'], false, 1));
});

test('buildMatchingPrompt formats each row with its own numbered option list', () => {
  const prompt = buildMatchingPrompt([
    { prompt: 'Organized Crime', options: ['Financially motivated group', 'Government-backed group'] },
    { prompt: 'Hacktivist', options: ['Politically motivated individual', 'Insider employee'] },
  ]);
  assert.match(prompt, /Row 1: "Organized Crime"/);
  assert.match(prompt, /1\. Financially motivated group/);
  assert.match(prompt, /2\. Government-backed group/);
  assert.match(prompt, /Row 2: "Hacktivist"/);
  assert.match(prompt, /Answer with one "Row N: <option text>" line per row:$/);
});

test('parseMatchingAnswer maps each row to its answered option', () => {
  const rows = [
    { options: ['Financially motivated group', 'Government-backed group'] },
    { options: ['Politically motivated individual', 'Insider employee'] },
  ];
  const rawText = 'Row 1: Financially motivated group\nRow 2: Politically motivated individual';
  const result = parseMatchingAnswer(rawText, rows);
  assert.deepEqual(result, [
    { index: 0, option: 'Financially motivated group' },
    { index: 1, option: 'Politically motivated individual' },
  ]);
});

test('parseMatchingAnswer is case-insensitive and tolerates surrounding whitespace', () => {
  const rows = [{ options: ['Alpha', 'Beta'] }];
  const result = parseMatchingAnswer('  row 1:   alpha  ', rows);
  assert.deepEqual(result, [{ index: 0, option: 'Alpha' }]);
});

test('parseMatchingAnswer throws when a row is missing from the response', () => {
  const rows = [{ options: ['Alpha'] }, { options: ['Beta'] }];
  assert.throws(() => parseMatchingAnswer('Row 1: Alpha', rows), /Row 2/);
});

test('parseMatchingAnswer throws when the answered text matches none of that row\'s options', () => {
  const rows = [{ options: ['Alpha', 'Beta'] }];
  assert.throws(() => parseMatchingAnswer('Row 1: Gamma', rows), /doesn't match any/);
});

test('detectRequiredAnswers handles English, Portuguese, and Spanish prompts', () => {
  assert.equal(detectRequiredAnswers('Choose two.'), 2);
  assert.equal(detectRequiredAnswers('Select 4 answers.'), 4);
  assert.equal(detectRequiredAnswers('Quais as três perguntas? (Escolha três.)'), 3);
  assert.equal(detectRequiredAnswers('Marque duas opções corretas.'), 2);
  assert.equal(detectRequiredAnswers('Seleccione cinco opciones.'), 5);
  assert.equal(detectRequiredAnswers('Which options apply?'), 2);
});

test('parseQuestionLabelText parses quiz labels regardless of language', () => {
  assert.deepEqual(parseQuestionLabelText('1 do 13 Perguntas'), { current: 1, total: 13 });
  assert.deepEqual(parseQuestionLabelText('1 of 20 Questions'), { current: 1, total: 20 });
  assert.deepEqual(parseQuestionLabelText('3 / 10'), { current: 3, total: 10 });
  assert.equal(parseQuestionLabelText('15 do 13'), null);
  assert.equal(parseQuestionLabelText('No numbers here'), null);
});

test('parseQuizProgressText parses EN/PT/ES quiz counters and ignores non-quiz text', () => {
  assert.deepEqual(parseQuizProgressText('... 1 do 13 Perguntas ...'), { current: 1, total: 13 });
  assert.deepEqual(parseQuizProgressText('2 de 10 Questões'), { current: 2, total: 10 });
  assert.deepEqual(parseQuizProgressText('4 of 20 Questions'), { current: 4, total: 20 });
  assert.deepEqual(parseQuizProgressText('1 / 5 Preguntas'), { current: 1, total: 5 });
  assert.equal(parseQuizProgressText('36.1. O Processo de Solução de Problemas 0 / 6'), null);
});

test('parseOutlineModuleNumber and matchesModuleHeading handle EN and PT-BR modules', () => {
  assert.equal(parseOutlineModuleNumber('36.1. O Processo de Solução de Problemas'), '36');
  assert.equal(parseOutlineModuleNumber('Final Project'), null);

  assert.equal(matchesModuleHeading('Módulo 36: Solucionar problemas comuns de rede 14%', '36'), true);
  assert.equal(matchesModuleHeading('Module 1. Networking Today', '1'), true);
  assert.equal(matchesModuleHeading('Module 10: Basic Router Configuration', '1'), false);
});

test('parseOutlineTopicText strips PT-BR and EN chips cleanly', () => {
  assert.equal(isOutlineTopicLockedText('Exame Final 1 Pré-requisito'), true);
  assert.equal(isOutlineTopicLockedText('36.1. O Processo 0 / 6'), false);

  assert.deepEqual(parseOutlineTopicText('37.7. Resumo do suporte de rede 100 Pts 0 / 3'), {
    number: '37.7',
    name: 'Resumo do suporte de rede',
    isLocked: false,
  });
  assert.deepEqual(parseOutlineTopicText('36.1. O Processo de Solução de Problemas 0 / 6'), {
    number: '36.1',
    name: 'O Processo de Solução de Problemas',
    isLocked: false,
  });
  assert.deepEqual(parseOutlineTopicText('Pesquisa de Fim do Curso 0 / 1'), {
    number: 'Pesquisa de Fim do Curso',
    name: 'Pesquisa de Fim do Curso',
    isLocked: false,
  });
  assert.deepEqual(parseOutlineTopicText('5.2. Lab - Test 1 Prerequisite'), {
    number: '5.2',
    name: 'Lab - Test',
    isLocked: true,
  });
});

test('section and button helpers classify EN and PT-BR Netacad labels', () => {
  assert.equal(isLabOrPracticeName('Lab - Configure Switch'), true);
  assert.equal(isLabOrPracticeName('Prática - Ping'), true);
  assert.equal(isLabOrPracticeName('36.1. Overview'), false);

  assert.equal(isGradedSectionName('36.6.3 Questionário sobre Solucionar Problemas'), true);
  assert.equal(isGradedSectionName('Module 5 Quiz'), true);
  assert.equal(isGradedSectionName('36.1.6 Verifique a sua compreensão'), false);
  assert.equal(isGradedSectionName('36.2.4 Verifique sua compreensão - Problemas da camada física'), false);
  assert.equal(isGradedSectionName('Check Your Understanding'), false);

  assert.equal(isSurveyOrFinalExamName('Pesquisa de Fim do Curso'), true);
  assert.equal(isSurveyOrFinalExamName('Fundamentos de Redes: Exame Final do Curso'), true);
  assert.equal(isSurveyOrFinalExamName('36.1. O Processo'), false);

  assert.equal(isSubmitButtonText('Enviar'), true);
  assert.equal(isSubmitButtonText('Submit'), true);
  assert.equal(isExcludedRevealButtonText('Mostrar feedback'), true);
  assert.equal(isExcludedRevealButtonText('Exibir transcrição'), true);
  assert.equal(isExcludedRevealButtonText('Tipos de Rede'), false);
  assert.equal(isNotSelectedDropdownText('Não selecionado'), true);
  assert.equal(isNotSelectedDropdownText('Not selected'), true);
});

test('extractGeminiResponseText ignores thinking parts and extracts final answer text', () => {
  const responseWithThought = {
    candidates: [
      {
        content: {
          parts: [
            { thought: true, text: 'Let me analyze options A, B, C...' },
            { text: 'B' },
          ],
        },
      },
    ],
  };
  assert.equal(extractGeminiResponseText(responseWithThought), 'B');
  assert.equal(extractGeminiResponseText({ candidates: [] }), '');
});

test('buildPrompt and buildMatchingPrompt prepend image note only when hasImages is true', () => {
  const plain = buildPrompt('Q?', ['1', '2'], false, 1);
  const withImg = buildPrompt('Q?', ['1', '2'], false, 1, true);
  assert.doesNotMatch(plain, /Image\(s\)\/exhibit/);
  assert.match(withImg, /^NOTE: Image\(s\)\/exhibit from this question are attached/);

  const matchPlain = buildMatchingPrompt([{ prompt: 'A', options: ['1'] }]);
  const matchImg = buildMatchingPrompt([{ prompt: 'A', options: ['1'] }], true);
  assert.doesNotMatch(matchPlain, /Image\(s\)\/exhibit/);
  assert.match(matchImg, /^NOTE: Image\(s\)\/exhibit from this question are attached/);
});

test('isQuizSubmissionScreenText detects PT-BR and EN submission screens', () => {
  assert.equal(isQuizSubmissionScreenText('Enviar minha avaliação'), true);
  assert.equal(isQuizSubmissionScreenText('Sim, confirmo meu envio'), true);
  assert.equal(isQuizSubmissionScreenText('Submit my assessment'), true);
  assert.equal(isQuizSubmissionScreenText('Qual protocolo resolve IP em MAC?'), false);
});

test('buildGeminiContentParts and buildOpenAiUserContent format multimodal payloads cleanly', () => {
  const imgs = [{ mimeType: 'image/png', data: 'QUJD' }];
  assert.deepEqual(buildGeminiContentParts('Prompt?', []), [{ text: 'Prompt?' }]);
  assert.deepEqual(buildGeminiContentParts('Prompt?', imgs), [
    { inlineData: { mimeType: 'image/png', data: 'QUJD' } },
    { text: 'Prompt?' },
  ]);

  assert.equal(buildOpenAiUserContent('Prompt?', []), 'Prompt?');
  assert.deepEqual(buildOpenAiUserContent('Prompt?', imgs), [
    { type: 'text', text: 'Prompt?' },
    { type: 'image_url', image_url: { url: 'data:image/png;base64,QUJD' } },
  ]);
});
