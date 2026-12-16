// shared.js - pure helper functions shared between content.js, background.js,
// and Node unit tests in tests/. Loaded in the service worker via importScripts,
// in content scripts via manifest.json, and in Node via require().

const IMAGE_INSTRUCTION_PREFIX =
  'NOTE: Image(s)/exhibit from this question are attached. Carefully inspect all diagrams, topology labels, IP addresses, tables, and CLI output in the image(s) before answering.\n\n';

function buildPrompt(question, options, isMultipleAnswer, requiredAnswers, hasImages = false) {
  const letters = options.map((_, idx) => String.fromCharCode(65 + idx));
  const formattedOptions = options
    .map((opt, idx) => `${letters[idx]}. ${opt}`)
    .join('\n');
  const availableLetters = letters.join(', ');
  const prefix = hasImages ? IMAGE_INSTRUCTION_PREFIX : '';

  if (isMultipleAnswer) {
    return `${prefix}IMPORTANT: This is a multiple-answer question. You MUST select EXACTLY ${requiredAnswers} correct answer(s). Not more, not less.

CRITICAL RULES:
1. You MUST provide EXACTLY ${requiredAnswers} letters
2. Separate letters with commas (e.g., "A,B" or "A,C,D")
3. Only use available letters: ${availableLetters}
4. No explanation, no extra text, no reasoning
5. ONLY output the ${requiredAnswers} correct letter(s)

Question: ${question}

Options:
${formattedOptions}

Answer with EXACTLY ${requiredAnswers} letter(s) separated by commas:`;
  }

  return `${prefix}Answer this question with ONLY ONE letter from the available options: ${availableLetters}

CRITICAL RULES:
1. Output ONLY ONE letter
2. No explanation, no extra text
3. Only use available letters: ${availableLetters}

Question: ${question}

Options:
${formattedOptions}

Answer with only ONE letter:`;
}

function parseAnswerLetters(rawText, options, isMultipleAnswer, requiredAnswers) {
  const answerText = (rawText || '').trim().toUpperCase();
  const validLetters = options.map((_, idx) => String.fromCharCode(65 + idx)).join('');
  const validLetterPattern = new RegExp(`[${validLetters}]`, 'g');

  if (isMultipleAnswer) {
    const letterMatches = answerText.match(validLetterPattern);
    if (!letterMatches || letterMatches.length === 0) {
      throw new Error(`Invalid answer format. Expected letters from ${validLetters}, got: ${answerText}`);
    }
    const answerIndices = [...new Set(letterMatches)].map(letter => letter.charCodeAt(0) - 65);
    if (answerIndices.length > requiredAnswers) {
      answerIndices.splice(requiredAnswers);
    }
    return answerIndices;
  }

  const letterMatch = answerText.match(validLetterPattern);
  if (!letterMatch) {
    throw new Error(`Invalid answer format. Expected one letter from ${validLetters}, got: ${answerText}`);
  }
  return letterMatch[0].charCodeAt(0) - 65;
}

function buildMatchingPrompt(rows, hasImages = false) {
  const rowsFormatted = rows
    .map((row, idx) => {
      const optionsFormatted = row.options
        .map((opt, optIdx) => `   ${optIdx + 1}. ${opt}`)
        .join('\n');
      return `Row ${idx + 1}: "${row.prompt}"\nOptions for Row ${idx + 1}:\n${optionsFormatted}`;
    })
    .join('\n\n');
  const prefix = hasImages ? IMAGE_INSTRUCTION_PREFIX : '';

  return `${prefix}This is a matching question. For each numbered row, pick the single best-matching option from that row's own option list.

CRITICAL RULES:
1. Output EXACTLY one line per row, in the format "Row N: <option text>"
2. Use the option text exactly as written in that row's list — do not paraphrase
3. No explanation, no extra text, no blank lines

${rowsFormatted}

Answer with one "Row N: <option text>" line per row:`;
}

function parseMatchingAnswer(rawText, rows) {
  const text = (rawText || '').trim();
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
  const rowAnswers = [];

  rows.forEach((row, idx) => {
    const rowNumber = idx + 1;
    const linePattern = new RegExp(`^Row\\s*${rowNumber}\\s*:\\s*(.+)$`, 'i');
    const matchingLine = lines.find((l) => linePattern.test(l));
    if (!matchingLine) {
      throw new Error(`Could not find an answer for Row ${rowNumber} in the AI's response: ${text}`);
    }
    const rawOption = matchingLine.match(linePattern)[1].trim();
    const bestOption =
      row.options.find((opt) => opt.toLowerCase() === rawOption.toLowerCase()) ||
      row.options.find(
        (opt) =>
          rawOption.toLowerCase().includes(opt.toLowerCase()) ||
          opt.toLowerCase().includes(rawOption.toLowerCase())
      );
    if (!bestOption) {
      throw new Error(
        `AI's answer for Row ${rowNumber} ("${rawOption}") doesn't match any of that row's options: ${row.options.join(', ')}`
      );
    }
    rowAnswers.push({ index: idx, option: bestOption });
  });

  return rowAnswers;
}

const REQUIRED_ANSWER_COUNT_MAP = {
  two: 2, dois: 2, duas: 2, dos: 2, '2': 2,
  three: 3, 'três': 3, tres: 3, '3': 3,
  four: 4, quatro: 4, cuatro: 4, '4': 4,
  five: 5, cinco: 5, '5': 5,
  six: 6, seis: 6, '6': 6,
};

function detectRequiredAnswers(questionText) {
  const text = (questionText || '').toLowerCase();
  const pattern = /(?:choose|select|pick|identify|escolh[ae]|selecione|marque|indique|identifique|quais(?:\s+(?:os|as))?|elij[ae]|seleccione|escoja)\s+(?:the\s+|as\s+|os\s+)?(two|dois|duas|dos|three|tr[eê]s|tres|four|quatro|cuatro|five|cinco|six|seis|2|3|4|5|6)\b/i;
  const match = text.match(pattern);
  if (match && match[1]) {
    const num = REQUIRED_ANSWER_COUNT_MAP[match[1].toLowerCase()];
    if (num) return num;
  }
  return 2;
}

function parseQuestionLabelText(text) {
  const match = (text || '').trim().match(/(\d+)\D+(\d+)/);
  if (!match) return null;
  const current = parseInt(match[1], 10);
  const total = parseInt(match[2], 10);
  if (!Number.isFinite(current) || !Number.isFinite(total) || current < 1 || total < current) {
    return null;
  }
  return { current, total };
}

function parseQuizProgressText(text) {
  const match = (text || '').match(
    /(\d+)\s*(?:of|de|do|da|sur|von|di|\/)\s*(\d+)\s*(?:Questions?|Perguntas?|Quest(?:õ|o)es?|Preguntas?|Fragen?|Domande?)/i
  );
  if (!match) return null;
  const current = parseInt(match[1], 10);
  const total = parseInt(match[2], 10);
  if (!Number.isFinite(current) || !Number.isFinite(total) || current < 1 || total < current) {
    return null;
  }
  return { current, total };
}

function parseOutlineModuleNumber(topicTitle) {
  const match = (topicTitle || '').trim().match(/^(\d+)\./);
  return match ? match[1] : null;
}

function matchesModuleHeading(headerText, moduleNum) {
  const numStr = String(moduleNum || '').trim();
  if (!/^\d+$/.test(numStr)) return false;
  const regex = new RegExp(`(?:Module|M[óo]dulo|Modul|Chapitre|Kapitel|Modulo)\\s+${numStr}(?!\\d)\\s*[.:]`, 'i');
  return regex.test((headerText || '').trim());
}

function isOutlineTopicLockedText(text) {
  return /\d+\s*(?:Prerequisites?|Pr[ée]-?requisitos?|Prerrequisitos?)\s*$/i.test((text || '').trim());
}

function parseOutlineTopicText(rawText) {
  const trimmed = (rawText || '').trim();
  if (!trimmed) return null;

  const isLocked = isOutlineTopicLockedText(trimmed);
  let cleaned = trimmed;
  let prev;
  do {
    prev = cleaned;
    cleaned = cleaned
      .replace(/\d+\s*(?:Prerequisites?|Pr[ée]-?requisitos?|Prerrequisitos?)\s*$/i, '')
      .replace(/\d+\s*\/\s*\d+\s*$/, '')
      .replace(/\d+\s*Pts\s*$/i, '')
      .trim();
  } while (cleaned !== prev);

  if (!cleaned) return null;

  const numberedMatch = cleaned.match(/^(\d+\.\d+)\.\s*(.+)$/);
  if (numberedMatch) {
    return {
      number: numberedMatch[1],
      name: numberedMatch[2].trim(),
      isLocked,
    };
  }

  return {
    number: cleaned,
    name: cleaned,
    isLocked,
  };
}

function isLabOrPracticeName(name) {
  return /^(?:lab|practice|laborat[óo]rio|pr[áa]tica)\s*[-–:]/i.test((name || '').trim());
}

function isGradedSectionName(name) {
  const trimmed = (name || '').trim();
  if (/verifique\s+(?:a\s+)?sua\s+compreens[ãa]o|check\s+your\s+understanding/i.test(trimmed)) {
    return false;
  }
  return /\b(?:quiz|exam|exame|checkpoint|ponto\s+de\s+verifica[çc][ãa]o|assessment|avalia[çc][ãa]o|test|teste|question[áa]rio)\b/i.test(trimmed);
}

function isSurveyName(name) {
  return /\b(?:survey|pesquisa|feedback)\b/i.test((name || '').trim());
}

function isSurveyOrFinalExamName(name) {
  return /\b(?:survey|pesquisa|feedback|final\s+exam|exame\s+final|certification|certifica[çc][ãa]o)\b/i.test(
    (name || '').trim()
  );
}

function isSubmitButtonText(text) {
  return /^(?:submit|enviar|submeter|entregar|verificar|check)$/i.test((text || '').trim());
}

function isExcludedRevealButtonText(text) {
  return /^(?:submit|enviar|submeter|entregar|show\s+feedback|mostrar\s+feedback|mostrar\s+coment[áa]rios|exibir\s+transcri[çc][ãa]o|ocultar\s+transcri[çc][ãa]o|show\s+transcript|hide\s+transcript|reset|redefinir|mostrar\s+resposta|show\s+answer)$/i.test(
    (text || '').trim()
  );
}

function isNotSelectedDropdownText(text) {
  return /not\s+selected|n[ãa]o\s+selecionad[oa]|no\s+seleccionad[oa]|select\s+an\s+option|selecione/i.test(
    (text || '').trim()
  );
}

function extractGeminiResponseText(data) {
  const parts = data && data.candidates && data.candidates[0] && data.candidates[0].content && data.candidates[0].content.parts;
  if (!Array.isArray(parts)) return '';

  const answerParts = parts
    .filter((p) => typeof (p && p.text) === 'string' && !p.thought)
    .map((p) => p.text);
  if (answerParts.length > 0) {
    return answerParts.join('').trim();
  }

  return parts
    .filter((p) => typeof (p && p.text) === 'string')
    .map((p) => p.text)
    .join('')
    .trim();
}

function isQuizSubmissionScreenText(text) {
  return /enviar\s+minha\s+avalia[çc][ãa]o|sim,\s*confirmo\s+meu\s+envio|tem\s+certeza\s+de\s+que\s+deseja\s+enviar|submit\s+my\s+assessment|confirm\s+my\s+submission|are\s+you\s+sure\s+you\s+want\s+to\s+submit|enviar\s+mi\s+evaluaci[óo]n/i.test(
    text || ''
  );
}

function buildGeminiContentParts(prompt, images = []) {
  const parts = [];
  if (Array.isArray(images)) {
    for (const img of images) {
      if (img && typeof img.mimeType === 'string' && img.mimeType && typeof img.data === 'string' && img.data) {
        parts.push({ inlineData: { mimeType: img.mimeType, data: img.data } });
      }
    }
  }
  parts.push({ text: prompt });
  return parts;
}

function buildOpenAiUserContent(prompt, images = []) {
  const validImages = Array.isArray(images)
    ? images.filter((img) => img && typeof img.mimeType === 'string' && img.mimeType && typeof img.data === 'string' && img.data)
    : [];
  if (validImages.length === 0) {
    return prompt;
  }
  return [
    { type: 'text', text: prompt },
    ...validImages.map((img) => ({
      type: 'image_url',
      image_url: { url: `data:${img.mimeType};base64,${img.data}` },
    })),
  ];
}

// Expose to Node for unit tests; ignored by the browser (module is undefined there).
if (typeof module !== 'undefined') {
  module.exports = {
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
    isSurveyName,
    isSurveyOrFinalExamName,
    isSubmitButtonText,
    isExcludedRevealButtonText,
    isNotSelectedDropdownText,
    extractGeminiResponseText,
    isQuizSubmissionScreenText,
    buildGeminiContentParts,
    buildOpenAiUserContent,
  };
}
