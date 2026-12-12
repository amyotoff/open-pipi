import { describe, expect, it } from 'vitest';
import { reportedToolSuccess } from './tool-result';

describe('reportedToolSuccess', () => {
    it('distinguishes an observation from a failed read', () => {
        const tool = 'home_assistant_get_state';
        const data = { operation: 'get_state', state: { entity_id: 'sensor.test', state: 'unknown' } };
        expect(reportedToolSuccess(tool, '[TOOL_RESULT]\nDevice data\n' + JSON.stringify(data))).toBe(true);
        expect(reportedToolSuccess(tool, '[TOOL_RESULT] Approval required')).toBe(false);
        expect(reportedToolSuccess(tool, '[TOOL_RESULT] {}')).toBe(false);
        expect(
            reportedToolSuccess(
                'home_assistant_list_entities',
                '[TOOL_RESULT] {"operation":"list_entities","entities":[],"unavailable":["sensor.test"]}'
            )
        ).toBe(true);
        expect(
            reportedToolSuccess('home_assistant_status', '[TOOL_RESULT] {"operation":"status","connected":true}')
        ).toBe(true);
    });

    it('uses the work status and help sections, ignoring failure words in their contents', () => {
        expect(
            reportedToolSuccess('family_delegate', '[WORK_RESULT]\n{"status":"completed","summary":"Disabled"}')
        ).toBe(true);
        expect(reportedToolSuccess('family_delegate', '[WORK_RESULT]\n{"status":"partial"}')).toBe(false);
        expect(
            reportedToolSuccess(
                'helper_lookup',
                '[TOOL_RESULT] Help reference\n--- help.md: Errors ---\nPermission denied'
            )
        ).toBe(true);
        expect(
            reportedToolSuccess('help_lookup', '[TOOL_RESULT] Help reference\nNo local help files were found.')
        ).toBe(false);
    });

    it.each([
        '[TOOL_ERROR] Try again',
        '[TOOL_RESULT] {"ok":false}',
        '[TOOL_RESULT] {"verified":false}',
        '[TOOL_RESULT] {"status":"blocked"}',
        '[TOOL_RESULT] {',
    ])('rejects explicit failure or malformed data: %s', (result) => {
        expect(reportedToolSuccess('update_item', result)).toBe(false);
    });

    it('leaves unrecognized results to existing tool checks', () => {
        expect(reportedToolSuccess('update_item', '[TOOL_RESULT] {"title":"Done"}')).toBeUndefined();
        expect(reportedToolSuccess('update_item', '[TOOL_RESULT] Updated 0')).toBeUndefined();
    });
});
