// Same-origin relay used only to move cloned camera video tracks from the
// registered connector page to the console utility frame. It carries no
// credentials and forwards nothing when no other page is listening.
const ports = new Set();

globalThis.onconnect = (event) => {
    const port = event.ports[0];
    ports.add(port);
    port.onmessage = (message) => {
        const data = message.data;
        if (data?.type !== 'relay') {
            return;
        }
        for (const other of ports) {
            if (other === port) {
                continue;
            }
            try {
                other.postMessage(data.payload, data.transfer || []);
            } catch {
                // A closed or restricted receiver must not break the call page.
            }
        }
    };
    port.start();
};
