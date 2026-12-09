Plays a short chime whenever a foreground agent finishes a turn or requests permission, without triggering desktop notification banners.

The daemon observes `agent.turn.after` (ignoring canceled turns and background agents) and `agent.permission.before`, then pushes an event over a plugin subscription to every connected Paseo client. Each client plays the matching MP3 chime (`done` or `request`) through Paseo's native `playAudio` API, so audio works on desktop, web, and mobile, including for agents running on remote hosts.

The two chimes (`done` and `request`) come from herdr's built-in notification sounds.
