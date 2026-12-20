// The official RTC SDK owns the default ICE configuration. Re-export it so the
// connector's authenticated TURN response supplements the same defaults rather
// than maintaining a second, drifting list in this repository.
export { DEFAULT_ICE_SERVERS } from '@voicetel.com/voiceml-rtc';
