import { ACKNOWLEDGMENT_REACTIONS, type AcknowledgmentReaction, type MessageReaction } from '../transports/types';

export const MESSAGE_REACTION_RULE = 'Message reactions';

export interface IncomingReaction {
    requiresText: boolean;
    allowProgress: boolean;
    send(emoji: MessageReaction, signal?: AbortSignal): Promise<boolean>;
}

export function readMessageReactionPreference(text: string): 'off' | 'sparse' | undefined {
    if (
        /(?:^|[\s,])(?:без|не (?:ставь|используй|присылай))\s+(?:эмод[зж]и|реакци[йию])/iu.test(text) ||
        /\b(?:no|without|stop (?:using|sending)|don['’]t (?:use|send))\s+(?:emojis?|reactions?)\b/iu.test(text)
    ) {
        return 'off';
    }
    if (/(?:^|[\s,])меньше\s+(?:эмод[зж]и|реакций)|\b(?:fewer|less)\s+(?:emojis?|reactions?)\b/iu.test(text)) {
        return 'sparse';
    }
    return undefined;
}

export function reactionInstructions(allowAcknowledgment: boolean, allowProgress: boolean): string {
    return [
        'Use native reactions sparingly. Honor both current and remembered preferences for fewer or no emoji or reactions.',
        'Always answer requests, questions, decisions and approvals with useful text. A reaction never approves, starts, or confirms an action. A user reporting something they already did is sharing an update.',
        allowAcknowledgment &&
            `For a genuine joke, thanks, celebration or social closure that needs no useful text, use a plain text reply, NO_SEND, or a reaction. For a reaction, put [[REACT:emoji]] alone on the first line and a short natural reply in the user's language on the next line, in case the reaction cannot be sent. Choose one of ${ACKNOWLEDGMENT_REACTIONS.join(' ')}. Avoid this format in turns that use tools.`,
        allowProgress &&
            'For substantial work you are actually starting, you may emit exactly [[REACT:👀]] alongside a long research, browsing, or delegation tool call in the same response. Omit it for quick work or when the user has asked for fewer reactions. Always give a text answer after the work.',
    ]
        .filter(Boolean)
        .join('\n');
}

export const PROGRESS_REACTION = '[[REACT:👀]]';
const REACTION_DIRECTIVE = /\[\[REACT:[^\]\r\n]*\]\]/giu;

export function startsWithSocialReaction(text: string): boolean {
    const candidate = text.trim();
    return candidate.startsWith('[[REACT:') && candidate !== PROGRESS_REACTION;
}

export function readAcknowledgmentReaction(
    text: string
): { emoji: AcknowledgmentReaction; fallback: string } | undefined {
    const match = /^\[\[REACT:([^\]\r\n]+)\]\][\t ]*\r?\n([\s\S]+)$/u.exec(text.trim());
    if (!match) return undefined;
    const emoji = ACKNOWLEDGMENT_REACTIONS.find((allowed) => allowed === match[1].replace(/\uFE0F/g, ''));
    const fallback = stripReactionDirectives(match[2]);
    return emoji && fallback ? { emoji, fallback } : undefined;
}

export function stripReactionDirectives(text: string): string {
    return text.replace(REACTION_DIRECTIVE, '').trim();
}
