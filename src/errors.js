import { Constants } from '@salesforce/scv-connector-base';

// The SDK's published bundle omits several VOICE_ERROR_TYPE names that its own
// source defines. Fall back to the source's values so a typed error keeps its type.
export const VOICE_ERROR_TYPE = Object.freeze(Object.fromEntries(
    [
        'GENERIC_ERROR',
        'CAN_NOT_SET_AGENT_CONFIG',
        'CAN_NOT_TOGGLE_RECORD',
        'CAN_NOT_TOGGLE_HOLD',
        'CAN_NOT_RESUME_CALL',
        'CAN_NOT_SWAP_PARTICIPANTS',
        'CAN_NOT_CONFERENCE',
        'CAN_NOT_ADD_PARTICIPANT',
        'CAN_NOT_HANGUP_PARTICIPANT',
        'CAN_NOT_UPDATE_CALL',
        'CAN_NOT_SUPERVISE_CALL',
        'CAN_NOT_DISCONNECT_SUPERVISOR',
        'CAN_NOT_BARGE_IN_SUPERVISOR',
    ].map((name) => [name, Constants.VOICE_ERROR_TYPE[name] || name]),
));

export class ConnectorError extends Error {
    constructor(message, type = VOICE_ERROR_TYPE.GENERIC_ERROR, options) {
        super(message, options);
        this.name = 'ConnectorError';
        this.type = type;
    }
}

export function requireCondition(condition, message, type) {
    if (!condition) {
        throw new ConnectorError(message, type);
    }
}
