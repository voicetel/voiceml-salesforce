import { LightningElement, api } from 'lwc';

export default class VoiceMlRtcUtility extends LightningElement {
    @api connectorUrl = '';

    get normalizedUrl() {
        if (!this.connectorUrl) {
            return '';
        }
        try {
            const parsed = new URL(this.connectorUrl);
            return parsed.protocol === 'https:' ? parsed.href : '';
        } catch {
            return '';
        }
    }

    get hasUrl() {
        return Boolean(this.normalizedUrl);
    }
}
