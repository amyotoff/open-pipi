import { describe, expect, it, vi } from 'vitest';
import { Script } from 'node:vm';
import type { SetupSafeStatus } from './service';
import { renderSetupPage } from './page';

function setupStatus(overrides: Partial<SetupSafeStatus> = {}): SetupSafeStatus {
    return {
        phase: 'ai',
        metadata: { profilePresent: false },
        provider: {
            status: 'missing',
            kind: 'openrouter',
            model: 'google/gemini-2.5-flash',
            configured: false,
            validated: false,
        },
        telegram: { status: 'missing', configured: false, validated: false, webhookConflict: false },
        owners: { existing: false, count: 0, status: 'missing' },
        pairing: { active: false },
        profile: { initialPack: 'jeeves', currentPack: 'jeeves' },
        runtime: {
            state: 'stopped',
            dataDir: '/private/data',
            background: false,
            message: 'Open PiPi is stopped.',
            dialogueVerified: false,
        },
        background: {
            supported: true,
            platform: 'darwin',
            explanation: 'PiPi is unavailable while this computer sleeps or is turned off.',
        },
        completed: false,
        ...overrides,
    };
}

type PageEvent = {
    target?: { dataset?: Record<string, string>; closest?: () => { dataset: Record<string, string> } };
    preventDefault?: () => void;
};
type PageListener = (event: PageEvent) => void | Promise<void>;

function runClient(status: SetupSafeStatus, fetch = vi.fn()) {
    const makeElement = () => ({
        textContent: '',
        disabled: false,
        hidden: false,
        value: '',
        className: '',
        dataset: {} as Record<string, string>,
        attributes: new Map<string, string>(),
        listeners: new Map<string, PageListener>(),
        classList: { toggle: () => undefined },
        querySelector: () => makeElement(),
        querySelectorAll: () => [],
        setAttribute(name: string, value: string) {
            this.attributes.set(name, value);
        },
        addEventListener(name: string, listener: PageListener) {
            this.listeners.set(name, listener);
        },
        replaceChildren: () => undefined,
        append: () => undefined,
    });
    const elements = new Map<string, ReturnType<typeof makeElement>>();
    const element = (selector: string) => {
        if (!elements.has(selector)) elements.set(selector, makeElement());
        return elements.get(selector)!;
    };
    const listeners = new Map<string, PageListener>();
    let poll: () => void | Promise<void> = () => undefined;
    const documentElement = { lang: '' };
    const html = renderSetupPage({ status, csrfToken: 'csrf-test' });
    const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1];
    if (!script) throw new Error('inline setup script is missing');
    new Script(script).runInNewContext({
        navigator: { language: status.language || 'en' },
        setInterval: (callback: typeof poll) => {
            poll = callback;
        },
        fetch,
        document: {
            documentElement,
            getElementById: element,
            querySelector: element,
            querySelectorAll: (selector: string) =>
                selector === '.progress span' ? Array.from({ length: 4 }, makeElement) : [],
            addEventListener: (event: string, callback: PageListener) => listeners.set(event, callback),
            createTextNode: () => makeElement(),
            createElement: () => makeElement(),
        },
    });
    return {
        element,
        documentElement,
        fetch,
        poll: () => poll(),
        changeModel(role: string, part: string, value: string) {
            const control = element(`model-${role}-${part}`);
            control.value = value;
            control.dataset.modelRole = role;
            return element('models-form').listeners.get('input')?.({ target: control });
        },
        language(language: string) {
            return listeners.get('click')?.({ target: { closest: () => ({ dataset: { language } }) } });
        },
        submit: () => element('models-form').listeners.get('submit')?.({ preventDefault: () => undefined }),
    };
}

const modelRoutes = {
    main: { provider: 'openrouter', model: 'google/gemini-2.5-flash', locked: false, keyConfigured: true },
    heartbeat: {
        provider: 'openrouter',
        model: 'google/gemini-2.5-flash',
        locked: false,
        keyConfigured: true,
        selection: 'inherit',
        protocol: 'chat',
    },
} as const;

describe('setup page', () => {
    it('presents the progressive private setup flow in English and Russian', () => {
        const html = renderSetupPage({ status: setupStatus(), csrfToken: 'csrf-test' });

        expect(html).toContain('PiPi starts as Jeeves — your personal assistant.');
        expect(html).toContain('PiPi начинает как Дживс — ваш личный ассистент.');
        expect(html).toContain('standing rules and role later');
        expect(html).toContain('постоянные правила и роль');
        expect(html).toContain('BotFather');
        expect(html).toContain('This is me');
        expect(html).toContain('Оставить работать в фоне');
        expect(html).toContain('cannot work while this computer is asleep or turned off');
    });

    it('keeps both credentials in private fields and posts through the protected local API', () => {
        const html = renderSetupPage({ status: setupStatus(), csrfToken: 'csrf-test' });

        expect(html.match(/type="password"/g)).toHaveLength(2);
        expect(html.match(/<form[^>]+method="post"[^>]+action="\/"/g)).toHaveLength(5);
        expect(html.match(/<fieldset disabled>/g)).toHaveLength(2);
        expect(html).toContain('JavaScript is required for private setup.');
        expect(html).toContain("'X-PiPi-CSRF':sessionToken");
        expect(html).toContain("request('/api/openrouter/key', { key:input.value })");
        expect(html).toContain("request('/api/telegram', { token:input.value })");
        expect(html).toContain("fetch('/api/status'");
        expect(html).not.toContain('Sign in with ChatGPT');
        expect(html).not.toContain('Sign in with Claude');
    });

    it('emits valid JavaScript for the complete inline setup client', () => {
        const html = renderSetupPage({ status: setupStatus(), csrfToken: 'csrf-test' });
        const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1];

        expect(script).toBeTruthy();
        if (!script) throw new Error('inline setup script is missing');
        expect(() => new Script(script)).not.toThrow();
    });

    it('offers optional model settings and both heartbeat presets without interrupting setup', () => {
        const status = setupStatus({ models: modelRoutes });
        const html = renderSetupPage({ status, csrfToken: 'csrf-test' });
        const client = runClient(status);

        expect(html).toContain('<details class="models" id="models-panel" hidden>');
        expect(html).toContain('Main model');
        expect(html).toContain('Основная модель');
        expect(html).not.toContain('Advanced models');
        expect(html).toContain('<option value="bison-31b">Bison 31B</option>');
        expect(html).toContain('<option value="liquid-d1.3-ultra">Liquid D1.3 Ultra</option>');
        expect(client.element('models-panel').hidden).toBe(false);
        expect(client.element('models-save').disabled).toBe(true);
        expect(client.element('model-main-id').value).toBe(modelRoutes.main.model);
        expect(client.element('model-main-id').attributes.get('list')).toBe('model-suggestions-openrouter');
        expect(client.element('model-heartbeat-custom').hidden).toBe(true);
        expect(client.element('[data-action=oauth]').disabled).toBe(false);
        expect(client.fetch).not.toHaveBeenCalled();
    });

    it('keeps unsaved model choices across polling and language changes and saves only those roles', async () => {
        const initial = setupStatus({ models: modelRoutes });
        const polled = setupStatus({
            models: {
                ...modelRoutes,
                heartbeat: {
                    ...modelRoutes.heartbeat,
                    model: 'baseten/bison-1',
                    selection: 'bison-31b',
                    protocol: 'decisions',
                },
            },
        });
        const saved = setupStatus({
            models: {
                main: { ...modelRoutes.main, model: 'openai/gpt-4.1-mini' },
                heartbeat: {
                    ...modelRoutes.heartbeat,
                    model: 'liquid/d1.3-ultra',
                    selection: 'liquid-d1.3-ultra',
                    protocol: 'decisions',
                },
            },
        });
        const fetch = vi
            .fn()
            .mockResolvedValueOnce(Response.json(polled))
            .mockResolvedValueOnce(Response.json({ state: saved }));
        const client = runClient(initial, fetch);

        await client.changeModel('main', 'id', 'openai/gpt-4.1-mini');
        await client.poll();
        expect(client.element('model-heartbeat-selection').value).toBe('bison-31b');
        await client.changeModel('heartbeat', 'selection', 'liquid-d1.3-ultra');
        await client.language('ru');
        expect(client.documentElement.lang).toBe('ru');
        expect(client.element('model-main-id').value).toBe('openai/gpt-4.1-mini');
        expect(client.element('model-heartbeat-selection').value).toBe('liquid-d1.3-ultra');
        expect(client.element('models-save').disabled).toBe(false);

        await client.submit();
        expect(fetch).toHaveBeenLastCalledWith(
            '/api/models',
            expect.objectContaining({
                method: 'POST',
                headers: expect.objectContaining({ 'X-PiPi-CSRF': 'csrf-test' }),
            })
        );
        expect(JSON.parse(fetch.mock.calls[1][1].body)).toEqual({
            main: 'openai/gpt-4.1-mini',
            heartbeat: { selection: 'liquid-d1.3-ultra' },
        });
        expect(client.element('model-heartbeat-current').textContent).toContain('liquid/d1.3-ultra');
        expect(client.element('models-save').disabled).toBe(true);
        expect(client.element('live').textContent).toBe('Сохранено.');
    });

    it.each([true, false])(
        'keeps the existing model split on a heartbeat-only edit (main locked: %s)',
        async (locked) => {
            const initial = setupStatus({
                models: { ...modelRoutes, main: { ...modelRoutes.main, split: true, locked, keyConfigured: false } },
            });
            const fetch = vi.fn().mockResolvedValueOnce(Response.json({ state: initial }));
            const client = runClient(initial, fetch);
            expect(client.element('model-main').disabled).toBe(locked);
            expect(client.element('model-main-note').textContent).toContain(
                'Chat and tools currently use different models.'
            );
            expect(client.element('model-main-note').textContent).toContain('This provider needs an API key.');
            expect(client.element('model-heartbeat-inherit').textContent).toBe('Use the existing tool model');
            if (locked) await client.changeModel('main', 'id', 'unrelated/ignored');

            await client.changeModel('heartbeat', 'selection', 'custom');
            await client.changeModel('heartbeat', 'provider', 'gemini');
            await client.changeModel('heartbeat', 'id', 'gemini-2.5-flash');
            expect(client.element('model-heartbeat-custom').hidden).toBe(false);
            expect(client.element('model-heartbeat-protocol').disabled).toBe(true);
            expect(client.element('model-heartbeat-protocol').value).toBe('chat');
            await client.submit();

            expect(fetch).toHaveBeenCalledTimes(1);
            expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual({
                heartbeat: { selection: 'custom', provider: 'gemini', model: 'gemini-2.5-flash', protocol: 'chat' },
            });
        }
    );

    it('does not replace a successful save with a status response issued before it', async () => {
        const initial = setupStatus({ models: modelRoutes });
        const saved = setupStatus({
            models: { ...modelRoutes, main: { ...modelRoutes.main, model: 'openai/gpt-4.1-mini' } },
            issue: {
                code: 'telegram_auth',
                message: 'Telegram needs attention.',
                retryable: false,
                target: 'telegram',
            },
        });
        const stale = Promise.withResolvers<Response>();
        const fetch = vi
            .fn()
            .mockReturnValueOnce(stale.promise)
            .mockResolvedValueOnce(Response.json({ state: saved }));
        const client = runClient(initial, fetch);
        const poll = client.poll();
        await client.changeModel('main', 'id', 'openai/gpt-4.1-mini');
        await client.submit();
        expect(client.element('live').textContent).toBe('Saved.');

        stale.resolve(Response.json(initial));
        await poll;
        expect(client.element('model-main-id').value).toBe('openai/gpt-4.1-mini');
        expect(client.element('models-save').disabled).toBe(true);
    });

    it('keeps models read-only while PiPi is active', async () => {
        const initial = setupStatus({ models: modelRoutes });
        const client = runClient(setupStatus({ ...initial, runtime: { ...initial.runtime, state: 'starting' } }));
        expect(client.element('model-main').disabled).toBe(true);
        expect(client.element('model-heartbeat').disabled).toBe(true);
        expect(client.element('models-save').disabled).toBe(true);
        await client.changeModel('main', 'id', 'openai/gpt-4.1-mini');
        await client.submit();
        expect(client.fetch).not.toHaveBeenCalled();
    });

    it('explains an invalid externally configured heartbeat route without submitting a replacement', async () => {
        const client = runClient(
            setupStatus({
                models: { ...modelRoutes, heartbeat: { ...modelRoutes.heartbeat, locked: true, invalid: true } },
            })
        );
        expect(client.element('model-heartbeat').disabled).toBe(true);
        expect(client.element('model-heartbeat-current').hidden).toBe(true);
        expect(client.element('model-heartbeat-note').textContent).toContain(
            'Check the provider, model ID, and protocol'
        );
        await client.submit();
        expect(client.fetch).not.toHaveBeenCalled();
    });

    it('keeps the owner card optional, bounded, and behind explicit consent', () => {
        const html = renderSetupPage({ status: setupStatus(), csrfToken: 'csrf-test' });

        expect(html).toContain('<details id="profile-card">');
        expect(html).toContain('Optional: tell PiPi a little about you');
        expect(html).toContain('maxlength="1204"');
        expect(html).toContain('maxlength="500"');
        expect(html).toContain('name="consent" required');
        expect(html).toContain("request('/api/profile'");
        expect(html).not.toContain("void request('/api/metadata'");
    });

    it('shows current character metadata without resetting a customized installation', () => {
        const html = renderSetupPage({
            status: setupStatus({
                profile: { initialPack: 'jeeves', currentPack: 'tutor', customized: true },
            }),
            csrfToken: 'csrf-test',
        });

        expect(html).toContain('"currentPack"');
        expect(html).toContain('tutor');
        expect(html).toContain('Your existing choice is preserved.');
        expect(html).not.toContain('/setup apply');
    });

    it('disables connection edits while running and hides completed owner pairing controls', () => {
        const html = renderSetupPage({
            status: setupStatus({
                owners: { existing: true, count: 1, status: 'ready' },
                runtime: {
                    state: 'ready',
                    dataDir: '/private/data',
                    background: false,
                    message: 'Ready.',
                    dialogueVerified: true,
                },
                metadata: { profilePresent: true, preferencesPending: true },
            }),
            csrfToken: 'csrf-test',
        });

        expect(html).toContain('Stop PiPi before changing AI, Telegram, or owner connection settings.');
        expect(html).toContain("document.querySelector('[data-action=pair]').hidden = ownerReady");
        expect(html).toContain("runtimeActive && kind !== 'runtime'");
        expect(html).toContain('Saved. Restart PiPi to apply these changes.');
    });

    it.each([
        ['stopped', 'foreground', 'en', false, 'PiPi is stopped.', false, true],
        ['starting', 'foreground', 'en', false, 'PiPi is starting', true, true],
        ['ready', 'foreground', 'en', false, 'Keep this setup command open', true, true],
        ['ready', 'foreground', 'en', true, 'Keep this setup command open', true, false],
        ['ready', 'background', 'en', true, 'You can close this setup', true, true],
        ['ready', 'background', 'ru', true, 'Настройку можно закрыть', true, true],
    ] as const)(
        'renders %s/%s in %s with dialogue proof %s',
        (runtimeState, mode, language, proof, message, foregroundDisabled, backgroundDisabled) => {
            const initial = setupStatus();
            const { element } = runClient(
                setupStatus({
                    language,
                    provider: { ...initial.provider, status: 'ready' },
                    telegram: { ...initial.telegram, status: 'ready' },
                    owners: { existing: true, count: 1, status: 'ready' },
                    runtime: { ...initial.runtime, state: runtimeState, mode, dialogueVerified: proof },
                })
            );
            expect(element('runtime-mode-status').textContent).toContain(message);
            expect(element('[data-action=start-foreground]').disabled).toBe(foregroundDisabled);
            expect(element('[data-action=start-background]').disabled).toBe(backgroundDisabled);
        }
    );

    it('escapes embedded state and the CSRF token before placing them in script source', () => {
        const html = renderSetupPage({
            status: setupStatus({
                issue: {
                    code: 'provider_auth',
                    message: '</script><script>globalThis.pwned=true</script>',
                    retryable: true,
                    target: 'ai',
                },
            }),
            csrfToken: '</script>',
        });

        expect(html).not.toContain('</script><script>globalThis.pwned=true</script>');
        expect(html).not.toContain('const sessionToken = "</script>"');
        expect(html).toContain('\\u003c/script\\u003e');
    });
});
