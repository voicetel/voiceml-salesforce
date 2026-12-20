import { describe, expect, it } from 'vitest';
import { normalizeAgent, normalizeDestination, normalizeTenant } from '../src/config.js';
import { CALLER_ID, callCenterConfig, CUSTOMER_NUMBER } from './helpers.js';

describe('connector configuration', () => {
    it('maps Salesforce tenant and agent fields without credentials', () => {
        const tenant = normalizeTenant(callCenterConfig());
        expect(tenant).toEqual({
            scrtBaseUrl: 'https://example.my.salesforce-scrt.com',
            orgId: '00D000000000000AAA',
            callCenterName: 'VoiceML_Contact_Center',
        });
        const agent = normalizeAgent(callCenterConfig(), { callerId: CALLER_ID });
        expect(agent.id).toBe('005000000000000AAA');
        expect(agent.callerId).toBe(CALLER_ID);
        expect(agent.contact.phoneNumber).toBe(CALLER_ID);
        expect(JSON.stringify(agent)).not.toContain('apiKey');
    });

    it('treats an absent contact center as standalone and a partial one as an error', () => {
        expect(normalizeTenant()).toBeNull();
        expect(normalizeTenant({})).toBeNull();
        expect(() => normalizeTenant({ scrtUrl: 'https://example.my.salesforce-scrt.com' })).toThrow('configuration is incomplete');
    });
    it('derives the agent identity from the RTC configuration when Salesforce supplies none', () => {
        const agent = normalizeAgent({}, { callerId: CALLER_ID, identity: 'agent1' });
        expect(agent.id).toBe('agent1');
        expect(agent.contact.phoneNumber).toBe(CALLER_ID);
        expect(normalizeAgent().callerId).toBeUndefined();
    });

    it('accepts a real E.164 destination and applies the Salesforce prefix', () => {
        expect(normalizeDestination({ phoneNumber: CUSTOMER_NUMBER })).toBe(CUSTOMER_NUMBER);
        expect(normalizeDestination({ phoneNumber: '16315550100', prefix: '+' })).toBe(CUSTOMER_NUMBER);
    });

    it.each(['+012345', '+1', 'not-a-number'])('rejects invalid destination %s', (destination) => {
        expect(() => normalizeDestination({ phoneNumber: destination, prefix: '+' })).toThrow('E.164');
    });

    it('rejects a destination with no country code or prefix', () => {
        expect(() => normalizeDestination({ phoneNumber: '16315550100' })).toThrow('E.164');
    });
});
