/* Checks of extension/background/player.js and server-client.js, run by
   test_playback.py. The audio, the server and the clock are fakes, so every
   test decides when a clip arrives and how much time passes. */

const STEP_MS = 10; // how finely the fake clock moves
const SAMPLE_RATE = 1000;
const SILENCE = 0.2; // seconds before and after the speech in each clip
const SPEECH = 1; // seconds of speech in each clip
const CLIP = SPEECH + 0.04; // what is played of it: some padding is kept

const ARTICLE = ["One a.", "Two b.", "Three c.", "Four d.", "Five e.", "Six f.", "Seven g."];

function Sentences(texts) {
	return texts.map((text, i) => ({ i, at: 0, text, kind: "body", newBlock: false }));
}

function Equal(actual, expected, what = "value") {
	const [a, e] = [JSON.stringify(actual), JSON.stringify(expected)];
	if (a !== e) throw new Error(`${what}: expected ${e}, got ${a}`);
}

function Near(actual, expected, what, tolerance = 0.025) {
	if (!(Math.abs(actual - expected) <= tolerance))
		throw new Error(`${what}: expected about ${expected}, got ${actual}`);
}

/* A Player of its own with everything around it faked. */
function MakeWorld() {
	let wall_ms = 0;
	let audio_ms = 0; // stands still while the audio context is suspended
	let context = null;
	let sources = [];
	let timers = [];
	let timer_id = 0;
	const texts = []; // a clip's loudness tells which of these it speaks

	class Source {
		constructor() {
			this.onended = null;
			this.from = this.until = Infinity;
			sources.push(this);
		}
		connect() {}
		start(when = 0, offset = 0, duration = Infinity) {
			this.from = Math.max(audio_ms, when * 1000);
			this.until = this.from + duration * 1000;
		}
		stop(when = 0) {
			this.until = Math.max(audio_ms, when * 1000);
		}
	}

	function MakeBuffer(samples) {
		return {
			sampleRate: SAMPLE_RATE,
			length: samples.length,
			duration: samples.length / SAMPLE_RATE,
			getChannelData: () => samples,
			copyToChannel: data => samples.set(data),
		};
	}

	class FakeAudioContext {
		constructor() {
			context = this;
			this.state = "running";
			this.destination = {};
		}
		get currentTime() {
			return audio_ms / 1000;
		}
		async suspend() {
			await null;
			this.state = "suspended";
		}
		async resume() {
			await null;
			this.state = "running";
		}
		async decodeAudioData(text) {
			if (!texts.includes(text)) texts.push(text);
			const samples = new Float32Array((2 * SILENCE + SPEECH) * SAMPLE_RATE);
			samples.fill((texts.indexOf(text) + 1) / 100, SILENCE * SAMPLE_RATE, (SILENCE + SPEECH) * SAMPLE_RATE);
			return MakeBuffer(samples);
		}
		createBuffer(channels, length) {
			return MakeBuffer(new Float32Array(length));
		}
		createBufferSource() {
			return new Source();
		}
	}

	const world = {
		heard: [], // { text, from, until } in seconds on the wall clock
		messages: [], // sent to the page
		requests: [], // POST /speak: { text, voice, speed, context, aborted, Reply }
		warmups: 0,
		servers_lost: 0,
		hold: false, // leave requests waiting until Reply() is called
		down: false, // nothing answers
		statuses: {}, // text -> HTTP status, when not 200
	};

	function Answer(text) {
		const status = world.statuses[text] || 200;
		// Each word takes an equal share of the speech.
		const found = [...text.matchAll(/\S+/g)];
		const words = found.map((m, k) => [
			m.index,
			m.index + m[0].length,
			1000 * (SILENCE + (SPEECH * k) / found.length),
		]);
		const headers = { "X-Applied-Speed": "1.0", "X-Words": JSON.stringify(words) };
		return {
			status,
			ok: status === 200,
			headers: { get: name => headers[name] ?? null },
			json: async () => ({ detail: { message: "No disk space." } }),
			arrayBuffer: async () => text, // decodeAudioData() makes the clip
		};
	}

	function Fetch(url, { body, signal }) {
		const request = JSON.parse(body);
		if (url.endsWith("/warmup")) {
			world.warmups++;
			return Promise.resolve({ ok: true });
		}
		return new Promise((resolve, reject) => {
			world.requests.push(request);
			request.aborted = false;
			request.Reply = () => {
				if (world.down) return reject(new TypeError("NetworkError"));
				resolve(Answer(request.text));
			};
			signal.addEventListener("abort", () => {
				request.aborted = true;
				reject(new DOMException("aborted", "AbortError"));
			});
			if (!world.hold) request.Reply();
		});
	}

	function SetTimer(run, ms) {
		timers.push({ id: ++timer_id, run, at: wall_ms + ms });
		return timer_id;
	}

	function ClearTimer(id) {
		timers = timers.filter(t => t.id !== id);
	}

	// Everything the fakes do finishes in microtasks.
	async function Settle() {
		for (let k = 0; k < 60; k++) await null;
	}

	function Listen() {
		if (context?.state !== "running") return;
		const audible = sources.filter(s => s.buffer && s.from <= audio_ms && audio_ms < s.until);
		if (audible.length > 1) throw new Error("two clips are playing at once");
		if (!audible.length) return;
		const loudness = audible[0].buffer.getChannelData(0).reduce((a, b) => Math.max(a, b), 0);
		const text = texts[Math.round(loudness * 100) - 1];
		const last = world.heard[world.heard.length - 1];
		if (last && last.source === audible[0]) last.until = (wall_ms + STEP_MS) / 1000;
		else world.heard.push({ text, source: audible[0], from: wall_ms / 1000, until: (wall_ms + STEP_MS) / 1000 });
	}

	world.Run = async seconds => {
		await Settle();
		for (let k = 0; k < Math.round((seconds * 1000) / STEP_MS); k++) {
			Listen();
			wall_ms += STEP_MS;
			if (context?.state === "running") audio_ms += STEP_MS;
			const ended = sources.filter(s => s.until <= audio_ms + 1e-6);
			sources = sources.filter(s => !ended.includes(s));
			for (const s of ended) s.onended?.();
			const due = timers.filter(t => t.at <= wall_ms);
			timers = timers.filter(t => !due.includes(t));
			for (const t of due) t.run();
			await Settle();
		}
	};
	world.Settle = Settle;
	world.Timers = () => timers.length;
	world.Texts = () => world.heard.map(h => h.text);
	world.Status = () => world.player.snapshot().status;
	world.Index = () => world.player.snapshot().index;
	world.Highlighted = () => world.messages.filter(m => m.type === "HIGHLIGHT").map(m => m.i);
	world.Words = () => world.messages.filter(m => m.type === "HIGHLIGHT_WORD");
	world.Request = text => world.requests.find(r => r.text === text);
	world.Start = async (chunks = Sentences(ARTICLE), options = {}) => {
		// start() settles once the first clip is there, which a test may hold back.
		world.player.start({ tabId: 1, title: "Title", chunks, modelLoaded: true, ...options });
		await Settle();
	};

	const storage = { get: async () => ({}), set: async () => {} };
	world.player = new Function(
		"AudioContext", "ConstantSourceNode", "fetch", "browser", "setTimeout", "clearTimeout",
		player_source + "\nreturn Player;"
	)(FakeAudioContext, Source, Fetch, { storage: { local: storage } }, SetTimer, ClearTimer);
	world.player.setHooks({
		onState() {},
		onServerLost: () => world.servers_lost++,
		sendToContent: m => world.messages.push(m),
	});
	return world;
}

const TESTS = {
	async "reads every sentence in order and highlights it"(w) {
		await w.Start();
		Equal(w.Status(), "playing", "status");
		await w.Run(12);
		Equal(w.Texts(), ARTICLE, "heard");
		Equal(w.Highlighted(), [0, 1, 2, 3, 4, 5, 6], "highlighted");
		Equal(w.messages[w.messages.length - 1].type, "CLEAR_HIGHLIGHT", "last message");
		Equal(w.Status(), "idle", "status");
	},

	async "leaves longer pauses around paragraphs and headings, not counting silence in clips"(w) {
		const chunks = Sentences(["A a.", "B b.", "C c.", "D d.", "E e."]);
		chunks[2].newBlock = true;
		chunks[3].kind = "heading";
		chunks[3].newBlock = true;
		chunks[4].i = 3; // the rest of a long sentence
		await w.Start(chunks);
		await w.Run(9);
		Equal(w.heard.length, 5, "clips heard");
		const gaps = w.heard.slice(1).map((h, k) => h.from - w.heard[k].until);
		[0.35, 0.65, 0.8, 0.1].forEach((gap, k) => Near(gaps[k], gap, `pause ${k + 1}`));
		Near(w.heard[0].until - w.heard[0].from, CLIP, "clip length");
	},

	async "pauses and carries on where it was"(w) {
		await w.Start();
		await w.Run(0.5);
		w.player.pause();
		await w.Run(5);
		Equal(w.Status(), "paused", "status");
		Near(w.heard[0].until, 0.5, "silent from");
		w.player.resume();
		Equal(w.Status(), "playing", "status");
		await w.Run(1);
		Equal(w.Texts(), ["One a.", "Two b."], "heard");
		Near(w.heard[0].until - w.heard[0].from, CLIP + 5, "end of the first clip");
	},

	async "stays silent when paused before the first clip arrives"(w) {
		w.hold = true;
		await w.Start();
		Equal(w.Status(), "buffering", "status");
		w.player.pause();
		await w.Settle();
		w.hold = false;
		w.requests.forEach(r => r.Reply());
		await w.Run(3);
		Equal(w.Status(), "paused", "status");
		Equal(w.Texts(), [], "heard while paused");
		w.player.resume();
		await w.Run(0.5);
		Equal(w.Status(), "playing", "status");
		Equal(w.Texts(), ["One a."], "heard");
	},

	async "keeps the highlight when paused between two sentences"(w) {
		await w.Start();
		await w.Run(CLIP + 0.1);
		w.player.pause();
		await w.Run(3);
		Equal(w.Highlighted(), [0], "highlighted while paused");
		w.player.resume();
		await w.Run(0.5);
		Equal(w.Highlighted(), [0, 1], "highlighted");
		Equal(w.Texts(), ["One a.", "Two b."], "heard");
	},

	async "skips ahead while a clip is on its way and drops what was skipped"(w) {
		w.hold = true;
		await w.Start();
		const first = w.Request("One a.");
		w.player.skip(1);
		w.player.skip(1);
		await w.Settle();
		Equal(first.aborted, true, "skipped request cancelled");
		Equal(w.Request("Three c.").aborted, false, "wanted request cancelled");
		first.Reply();
		w.Request("Two b.").Reply();
		await w.Run(1);
		Equal(w.Texts(), [], "heard before its clip arrived");
		w.Request("Three c.").Reply();
		await w.Run(0.5);
		Equal(w.Texts(), ["Three c."], "heard");
		Equal(w.Index(), 3, "position");
	},

	async "doesn't highlight a sentence skipped just before it starts"(w) {
		await w.Start();
		await w.Run(CLIP + 0.1);
		w.player.skip(1);
		await w.Run(0.8);
		Equal(w.Highlighted(), [0, 2], "highlighted");
		Equal(w.Texts(), ["One a.", "Three c."], "heard");
	},

	async "uses the clip that arrives for a sentence left and returned to"(w) {
		w.hold = true;
		await w.Start();
		w.player.skip(1);
		w.player.skip(-1);
		await w.Settle();
		w.requests.filter(r => !r.aborted).forEach(r => r.Reply());
		await w.Run(0.5);
		Equal(w.Texts(), ["One a."], "heard");
	},

	async "skips back, and by whole sentences when one is split"(w) {
		const chunks = Sentences(["A a.", "B b,", "c c.", "D d."]);
		chunks[2].i = 1;
		chunks[3].i = 2;
		await w.Start(chunks);
		await w.Run(0.2);
		w.player.skip(-1);
		await w.Run(0.2);
		Equal(w.Index(), 1, "position after skipping back from the start");
		w.player.skip(1);
		await w.Run(CLIP + 0.5); // now in the second part
		w.player.skip(1);
		await w.Run(0.2);
		Equal(w.Index(), 3, "position after skipping on");
		w.player.skip(-1);
		await w.Run(0.2);
		Equal(w.Texts(), ["A a.", "A a.", "B b,", "c c.", "D d.", "B b,"], "heard");
		Equal(w.player.snapshot().total, 3, "total");
	},

	async "ends when skipping past the last sentence"(w) {
		await w.Start(Sentences(["A a."]));
		await w.Run(0.2);
		w.player.skip(1);
		await w.Run(1);
		Equal(w.Status(), "idle", "status");
		Near(w.heard[0].until, 0.2, "silent from");
	},

	async "stays paused when skipping while paused"(w) {
		await w.Start();
		await w.Run(0.2);
		w.player.pause();
		w.player.skip(1);
		await w.Run(2);
		Equal(w.Status(), "paused", "status");
		Equal(w.Index(), 2, "position");
		Equal(w.Texts(), ["One a."], "heard while paused");
		w.player.resume();
		await w.Run(0.2);
		Equal(w.Texts(), ["One a.", "Two b."], "heard");
	},

	async "restarts the sentence at a new speed without asking the server again"(w) {
		await w.Start();
		await w.Run(0.5);
		const asked = w.requests.length;
		await w.player.setSpeed(2);
		await w.Settle();
		Equal(w.requests.length, asked, "requests");
		await w.Run(1);
		Equal(w.Texts(), ["One a.", "One a.", "Two b."], "heard");
		Near(w.heard[1].until - w.heard[1].from, CLIP / 2, "clip length");
		Near(w.heard[2].from - w.heard[1].until, 0.35 / 2, "pause");
		await w.player.setSpeed(99);
		Equal(w.player.getSettings().speed, 3, "fastest");
		await w.player.setSpeed(0);
		Equal(w.player.getSettings().speed, 0.5, "slowest");
	},

	async "keeps its place when the server is lost"(w) {
		await w.Start();
		await w.Run(0.5);
		w.down = true;
		await w.Run(8);
		Equal(w.Texts(), ARTICLE.slice(0, 4), "heard from the clips it had");
		Equal(w.Status(), "error", "status");
		Equal(w.player.snapshot().error.code, "SERVER_LOST", "error");
		Equal(w.servers_lost, 1, "times reported");
		Equal(w.Index(), 5, "position");

		w.down = false;
		w.player.serverBack();
		await w.Run(1);
		Equal(w.Status(), "paused", "status when the server is back");
		Equal(w.heard.length, 4, "clips heard before resuming");
		w.hold = true;
		w.player.resume(false);
		await w.Settle();
		Equal(w.Status(), "loading_model", "status after a restart of the server");
		Equal(w.warmups, 1, "warmups");
		w.hold = false;
		w.requests.forEach(r => r.Reply());
		await w.Run(5);
		Equal(w.Texts(), ARTICLE, "heard");
	},

	async "keeps its place and says why when the model is unavailable"(w) {
		w.statuses["Two b."] = 503;
		await w.Start();
		await w.Run(3);
		Equal(w.player.snapshot().error, { code: "MODEL_UNAVAILABLE", message: "No disk space." }, "error");
		Equal(w.Index(), 2, "position");
		w.statuses = {};
		w.player.resume();
		await w.Run(0.5);
		Equal(w.Texts(), ["One a.", "Two b."], "heard");
	},

	async "leaves out a sentence that can't be spoken"(w) {
		w.statuses["Two b."] = 500;
		w.statuses["Seven g."] = 500;
		await w.Start();
		await w.Run(12);
		Equal(w.Texts(), ["One a.", "Three c.", "Four d.", "Five e.", "Six f."], "heard");
		Equal(w.Status(), "idle", "status");
	},

	async "tries a failed sentence once more"(w) {
		w.hold = true;
		await w.Start();
		w.statuses["One a."] = 500;
		w.requests[0].Reply();
		await w.Settle();
		w.statuses = {};
		Equal(w.requests.map(r => r.text), ["One a.", "One a."], "requests");
		w.requests[1].Reply();
		await w.Run(0.2);
		Equal(w.Texts(), ["One a."], "heard");
	},

	async "goes silent when its tab closes, but not when another does"(w) {
		await w.Start();
		await w.Run(0.2);
		w.player.tabClosed(2);
		await w.Run(0.2);
		Equal(w.Status(), "playing", "status after another tab closed");
		w.player.tabClosed(1);
		await w.Run(3);
		Near(w.heard[0].until, 0.4, "silent from");
		Equal(w.Status(), "idle", "status");
		Equal(w.player.snapshot().error.code, "PAGE_GONE", "error");
	},

	async "ignores a clip that arrives after stopping or closing the tab"(w) {
		for (const End of [() => w.player.stop(), () => w.player.tabClosed(1)]) {
			w.hold = true;
			w.requests.length = 0;
			await w.Start();
			const request = w.requests[0];
			End();
			Equal(request.aborted, true, "request cancelled");
			request.Reply();
			await w.Run(1);
			Equal(w.Texts(), [], "heard");
			Equal(w.Status(), "idle", "status");
		}
	},

	async "plays aloud after stopping while paused"(w) {
		await w.Start();
		await w.Run(0.2);
		w.player.pause();
		await w.Run(0.2);
		w.player.stop();
		await w.Start(Sentences(["New n."]), { tabId: 2 });
		await w.Run(0.2);
		Equal(w.Texts(), ["One a.", "New n."], "heard");
	},

	async "returns to the old article when a new page can't be read"(w) {
		await w.Start();
		await w.Run(CLIP + 0.5);
		w.player.markExtracting();
		await w.Run(3);
		Equal(w.Texts(), ["One a.", "Two b."], "heard while extracting");
		w.player.cancelExtracting();
		Equal([w.Status(), w.Index()], ["paused", 2], "status and position");
		w.player.resume();
		await w.Run(0.5);
		Equal(w.Texts(), ["One a.", "Two b.", "Two b."], "heard");
	},

	async "stays silent when skipping after a new page couldn't be read"(w) {
		await w.Start();
		await w.Run(0.2);
		w.player.markExtracting();
		w.player.cancelExtracting();
		w.player.skip(1);
		await w.Run(1);
		Equal([w.Status(), w.Index()], ["paused", 2], "status and position");
		Equal(w.Texts(), ["One a."], "heard");
	},

	async "stays silent when the speed changes while another page is extracted"(w) {
		await w.Start();
		await w.Run(0.2);
		w.player.markExtracting();
		await w.player.setSpeed(2);
		await w.Run(1);
		Equal(w.heard.length, 1, "clips heard");
		Equal(w.Status(), "extracting", "status");
	},

	async "drops the old article when a new one starts"(w) {
		w.hold = true;
		await w.Start();
		const old = [...w.requests];
		await w.Start(Sentences(["New n."]), { tabId: 2 });
		old.forEach(r => r.Reply());
		w.Request("New n.").Reply();
		await w.Run(3);
		Equal(w.Texts(), ["New n."], "heard");
	},

	async "highlights words as they are spoken, at any speed"(w) {
		const text = "aa bb cc dd"; // a word every 250 ms
		for (const speed of [1, 2]) {
			w.messages.length = 0;
			await w.player.setSpeed(speed);
			await w.Start([{ i: 0, at: 100, text, kind: "body", newBlock: true }]);
			await w.Run(0.4 / speed);
			Equal(w.Words().map(m => [m.start, m.end]), [[100, 102], [103, 105]], "words so far");
			w.player.pause();
			await w.Run(2);
			Equal(w.Words().length, 2, "words while paused");
			Equal(w.Timers(), 0, "timers while paused");
			w.player.resume();
			await w.Run(0.7 / speed);
			Equal(w.Words().length, 4, "words in all");
		}
	},

	async "changes voice from the next sentence on"(w) {
		await w.Start();
		await w.Run(0.5);
		w.requests.length = 0;
		await w.player.setVoice("drama3", "other");
		await w.Run(1.2);
		Equal(w.Texts(), ["One a.", "Two b."], "heard");
		Near(w.heard[0].until - w.heard[0].from, CLIP, "clip length");
		Equal([...new Set(w.requests.map(r => r.voice))], ["other"], "voices asked for");
		Equal(w.Request("Two b.") !== undefined, true, "next sentence asked for again");
	},

	async "starts in the middle of a sentence"(w) {
		const chunks = Sentences(["Aa aa.", "Bb bb bb.", "Cc cc."]);
		const opening = { pos: 1, chunk: { ...chunks[1], at: 3, text: "bb bb." } };
		await w.Start(chunks, { startIndex: 1, opening });
		await w.Run(0.2);
		Equal(w.Words()[0].start, 3, "first word");
		await w.player.setSpeed(2);
		await w.Run(0.2);
		Equal(w.Texts(), ["bb bb.", "bb bb."], "heard after a speed change");
		w.player.skip(1);
		await w.Run(0.2);
		w.player.skip(-1);
		await w.Run(0.2);
		Equal(w.Texts().slice(2), ["Cc cc.", "Bb bb bb."], "heard after skipping on and back");
	},

	async "reads the whole first sentence when skipping back from the middle of it"(w) {
		const chunks = Sentences(["Aa aa.", "Bb bb."]);
		await w.Start(chunks, { opening: { pos: 0, chunk: { ...chunks[0], at: 3, text: "aa." } } });
		await w.Run(0.2);
		w.player.skip(-1);
		await w.Run(0.2);
		Equal(w.Texts(), ["aa.", "Aa aa."], "heard");
	},

	async "sends the article along only for ambiguous units"(w) {
		await w.Start(Sentences(["It flew 5nm.", "It landed."]));
		Equal(w.Request("It flew 5nm.").context, "Title It flew 5nm. It landed.", "context");
		Equal(w.Request("It landed.").context, "", "context");
	},

	async "asks only for the next few sentences"(w) {
		await w.Start();
		Equal(w.requests.map(r => r.text), ARTICLE.slice(0, 4), "requests");
	},
};

async function RunAll() {
	const results = [];
	for (const [name, Test] of Object.entries(TESTS)) {
		const error = await Test(MakeWorld()).then(() => null, e => e.stack ? `${e}\n${e.stack}` : String(e));
		results.push([name, error]);
	}
	return results;
}
