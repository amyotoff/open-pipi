export function isStandaloneThanks(text: string, addressedToAssistant = false): boolean {
    const body = addressedToAssistant
        ? text
              .trim()
              .replace(/^@\w+[:,]?\s+|[\s,]+@\w+[.!]*$/gu, '')
              .trim()
        : text.trim();
    return /^(?:спасибо(?: большое)?|большое спасибо|благодарю|мерси|спс|пасиб|thanks(?: a lot)?|thank you(?: so much)?|thx|grazie(?: mille)?|merci(?: beaucoup)?|gracias|danke)(?:[.!…\s🙏]|❤\uFE0F?)*$/iu.test(
        body
    );
}

export function isNoSendSentinel(text: string): boolean {
    const meaningfulLines = text
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
        // A malformed repeated sentinel used to reach addDailyBriefLink, which
        // appended this operational note and made the noise even harder to
        // recognize on the next turn.
        .filter((line) => !/^brief:\s/i.test(line));

    if (meaningfulLines.length === 0) return false;

    return meaningfulLines.every((line) => {
        const normalized = line
            .replace(/^["'`]+|["'`.!?]+$/g, '')
            .replace(/^\[\s*|\s*\]$/g, '')
            .replace(/[\s-]+/g, '_')
            .toUpperCase();

        return normalized === 'NO_SEND';
    });
}

const UNSOLICITED_TAIL_START =
    /^(?:если\s+(?:(?:появятся|будут|возникнут)\s+(?:новые\s+)?(?:вводные|вопросы|задачи|изменения)|(?:что(?:-то)?\s+)?понадобится|нужно\s+будет)|могу\s+(?:также|ещ[её])|также\s+могу|я\s+на\s+связи|обращай(?:ся|тесь)|дай(?:те)?\s+знать|пиши(?:те)?\b|let\s+me\s+know|feel\s+free|i\s+can\s+also|i(?:'m|\s+am)\s+(?:here|available))/i;
const GOOGLE_DOCS_TOPIC = /(?:google\s+docs?|google[-\s]?док(?:умент)?|гугл[-\s]?док(?:умент)?)/i;

/**
 * Models like to append empty invitations to continue the conversation.
 * Removing only trailing paragraphs/sentences keeps useful conditional
 * instructions intact while preventing "if anything changes, I'm here" noise.
 */
function stripUnsolicitedTail(text: string): string {
    const blocks = text
        .trim()
        .split(/\n{2,}/)
        .map((block) => block.trim())
        .filter(Boolean);

    while (blocks.length > 0 && UNSOLICITED_TAIL_START.test(blocks[blocks.length - 1])) {
        blocks.pop();
    }

    if (blocks.length === 0) return '';

    const lastIndex = blocks.length - 1;
    blocks[lastIndex] = blocks[lastIndex]
        .replace(
            /(?:\s+)(если\s+(?:(?:появятся|будут|возникнут)\s+(?:новые\s+)?(?:вводные|вопросы|задачи|изменения)|(?:что(?:-то)?\s+)?понадобится|нужно\s+будет)[\s\S]*)$/i,
            ''
        )
        .trim();

    return blocks.filter(Boolean).join('\n\n').trim();
}

function stripUnsolicitedGoogleDocs(text: string, currentMessage: string): string {
    if (GOOGLE_DOCS_TOPIC.test(currentMessage)) return text;

    return text
        .split(/\r?\n/)
        .filter((line) => !GOOGLE_DOCS_TOPIC.test(line))
        .join('\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}

export function cleanAssistantReply(text: string, prompt: string): string {
    return stripUnsolicitedGoogleDocs(stripUnsolicitedTail(text), prompt);
}
