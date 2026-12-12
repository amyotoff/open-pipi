// Only interpret known result envelopes. Free text still uses the legacy checks in the model loop.
export function reportedToolSuccess(tool: string, result: string): boolean | undefined {
    if (result.startsWith('[TOOL_ERROR]')) return false;
    if (tool === 'helper_lookup' || tool === 'help_lookup') {
        return result.startsWith('[TOOL_RESULT] Help reference\n') && /^--- (?:help|README)\.md: .+ ---$/m.test(result);
    }

    const read =
        tool === 'home_assistant_status' ||
        tool === 'home_assistant_get_state' ||
        tool === 'home_assistant_list_entities';
    const delegated = tool === 'family_delegate' && result.startsWith('[WORK_RESULT]');
    if (!read && !delegated && !/^\[TOOL_RESULT\]\s*\{/.test(result)) return undefined;
    if (read && !result.startsWith('[TOOL_RESULT]')) return false;
    try {
        const data = JSON.parse(result.slice(result.indexOf('{')));
        if (data.ok === false || data.success === false || data.accepted === false || data.verified === false)
            return false;
        if (delegated) return data.status === 'completed';
        if (tool === 'home_assistant_status') return data.operation === 'status' && data.connected === true;
        if (tool === 'home_assistant_get_state') {
            return (
                data.operation === 'get_state' &&
                typeof data.state?.entity_id === 'string' &&
                typeof data.state.state === 'string'
            );
        }
        if (tool === 'home_assistant_list_entities') {
            return (
                data.operation === 'list_entities' && Array.isArray(data.entities) && Array.isArray(data.unavailable)
            );
        }
        if (['failed', 'blocked', 'partial', 'error'].includes(data.status)) return false;
        return undefined;
    } catch {
        return false;
    }
}
