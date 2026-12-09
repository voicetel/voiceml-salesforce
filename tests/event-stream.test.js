import { beforeEach, describe, expect, it, vi } from 'vitest';
import { VoiceMLEventStream } from '../src/event-stream.js';
import { EventEmitter } from '../src/events.js';

class FakeEventSource {
    static CLOSED = 2;
    static instances = [];
    constructor(url) {
        this.url = url;
        this.listeners = new Map();
        this.readyState = 1;
        this.close = vi.fn();
        FakeEventSource.instances.push(this);
    }
    addEventListener(type, listener) {
        this.listeners.set(type, listener);
    }
}

describe('browser VoiceML event stream', () => {
    beforeEach(() => {
        FakeEventSource.instances = [];
    });

    it('routes recording and transcription messages into the softphone adapter', () => {
        const softphone = new EventEmitter();
        const recording = vi.fn();
        const transcription = vi.fn();
        softphone.on('recording', recording);
        softphone.on('transcription', transcription);
        const stream = new VoiceMLEventStream({ url: 'https://connector.example.com/events/token', softphone, eventSourceClass: FakeEventSource });
        stream.start();
        const source = FakeEventSource.instances[0];
        source.listeners.get('voiceml')({ data: JSON.stringify({ type: 'recording', recordingSid: 'RE1' }) });
        source.listeners.get('voiceml')({ data: JSON.stringify({ type: 'transcription', text: 'hello' }) });
        source.listeners.get('voiceml')({ data: JSON.stringify({ type: 'ignored' }) });
        expect(recording).toHaveBeenCalledWith({ type: 'recording', recordingSid: 'RE1' });
        expect(transcription).toHaveBeenCalledWith({ type: 'transcription', text: 'hello' });
        stream.close();
        expect(source.close).toHaveBeenCalledOnce();
    });

    it('reports malformed events without throwing into the browser event loop', () => {
        const softphone = new EventEmitter();
        const failure = vi.fn();
        softphone.on('error', failure);
        const stream = new VoiceMLEventStream({ url: 'https://connector.example.com/events/token', softphone, eventSourceClass: FakeEventSource });
        stream.start();
        FakeEventSource.instances[0].listeners.get('voiceml')({ data: '{bad' });
        expect(failure).toHaveBeenCalledOnce();
    });
});
