export type ActionReceipt =
    | { action: 'reminder'; status: 'created'; id: string; schedule: string }
    | {
          action: 'phone_call';
          status: 'not_sent' | 'submission_unknown' | 'result_unknown' | 'ended' | 'failed';
          goalAchieved?: boolean;
          summary?: string;
      };

export function formatActionReceipt(receipt: ActionReceipt): string {
    if (receipt.action === 'reminder') return `Reminder #${receipt.id} set for ${receipt.schedule}`;
    switch (receipt.status) {
        case 'not_sent':
            return 'The call request was not sent.';
        case 'submission_unknown':
            return 'The provider could not confirm whether it accepted the call request. The call was not retried.';
        case 'result_unknown':
            return 'The provider accepted the call request, but the result is unknown. The call was not retried.';
        case 'failed':
            return 'The provider accepted the call request and reported that the call failed.';
        case 'ended':
            return [
                receipt.goalAchieved === true
                    ? 'The call ended and the goal was achieved.'
                    : receipt.goalAchieved === false
                      ? 'The call ended without achieving the goal.'
                      : 'The call ended. The provider did not confirm whether the goal was achieved.',
                receipt.summary,
            ]
                .filter(Boolean)
                .join(' ');
    }
}
