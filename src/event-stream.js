export class VoiceMLEventStream {
    constructor({ url, softphone, eventSourceClass = globalThis.EventSource }) {
        if (!url || !eventSourceClass) {
            throw new Error('EventSource and an event stream URL are required');
        }
        this.url = url;
        this.softphone = softphone;
        this.EventSource = eventSourceClass;
        this.source = null;
    }

    start() {
        if (this.source) {
            return;
        }
        this.source = new this.EventSource(this.url);
        this.source.addEventListener('voiceml', (message) => {
            try {
                const event = JSON.parse(message.data);
                if (event?.type && ['recording', 'transcription', 'message', 'message-status', 'rtc-message-send'].includes(event.type)) {
                    this.softphone.emit(event.type, event);
                }
            } catch (error) {
                this.softphone.emit('error', { error });
            }
        });
        this.source.addEventListener('error', () => {
            if (this.source?.readyState === this.EventSource.CLOSED) {
                this.softphone.emit('error', { error: new Error('VoiceML event stream closed') });
            }
        });
    }

    close() {
        this.source?.close();
        this.source = null;
    }
}
