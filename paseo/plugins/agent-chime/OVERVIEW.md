Plays a short chime whenever a foreground agent finishes a turn or requests permission, without triggering desktop notification banners.

Runs entirely in the Paseo client (no daemon plugin subprocess): it observes `agent_update` transitions through `client.paseo.agents` (ignoring background and internal agents) and plays the matching MP3 chime (`done` or `request`) through Paseo's native `playAudio` API, so audio works on desktop, web, and mobile, including for agents on remote hosts.

The two chimes (`done` and `request`) come from herdr's built-in notification sounds.
