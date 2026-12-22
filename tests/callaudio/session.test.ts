import { describe, expect, test } from "bun:test";
import type { Logger } from "../../src/server/app.ts";
import type {
  CaptureOptions,
  Graph,
  GraphListener,
  GraphObject,
  StreamOptions,
} from "../../src/server/callaudio/graph.ts";
import {
  CallAudioSession,
  type CallAudioState,
  classifyHeadsetObject,
  type MicrophoneHolder,
} from "../../src/server/callaudio/session.ts";

const ADDRESS = "E8:D5:2B:3D:EA:9A";
const SOURCE: GraphObject = {
  id: 70,
  kind: "node",
  props: { "node.name": "bluez_input.E8_D5_2B_3D_EA_9A.0", "media.class": "Audio/Source" },
};
const SINK: GraphObject = {
  id: 71,
  kind: "node",
  props: { "node.name": "bluez_output.E8_D5_2B_3D_EA_9A.1", "media.class": "Audio/Sink" },
};
const PHONE: GraphObject = {
  id: 60,
  kind: "device",
  props: { "device.api": "bluez5", "device.name": "bluez_card.E8_D5_2B_3D_EA_9A", "api.bluez5.address": ADDRESS },
};

const silent: Logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };

/** A graph that records what the session asks of it and lets the test play the daemon. */
class FakeGraph implements Graph {
  captures: Array<CaptureOptions & { closed: boolean }> = [];
  playbacks: Array<StreamOptions & { closed: boolean; written: Uint8Array[] }> = [];
  closed = false;
  failStreams = false;

  constructor(readonly listener: GraphListener) {}

  capture(options: CaptureOptions) {
    if (this.failStreams) throw new Error("refused");
    const record = { ...options, closed: false };
    this.captures.push(record);
    return {
      close: () => {
        record.closed = true;
      },
    };
  }

  playback(options: StreamOptions) {
    const record = { ...options, closed: false, written: [] as Uint8Array[] };
    this.playbacks.push(record);
    return {
      write: (pcm: Uint8Array) => {
        record.written.push(pcm);
      },
      close: () => {
        record.closed = true;
      },
    };
  }

  close(): void {
    this.closed = true;
  }
}

function setup(options: { failConnects?: number; slow?: boolean } = {}) {
  const graphs: FakeGraph[] = [];
  const timers: Array<{ task: () => void; ms: number; cancelled: boolean }> = [];
  let failures = options.failConnects ?? 0;
  const session = new CallAudioSession({
    log: silent,
    connect: (listener) => {
      if (failures > 0) {
        failures -= 1;
        throw new Error("the daemon is not reachable");
      }
      const graph = new FakeGraph(listener);
      graphs.push(graph);
      if (!options.slow) listener.ready("1.4.2");
      return graph;
    },
    later: (task, ms) => {
      const timer = { task, ms, cancelled: false };
      timers.push(timer);
      return () => {
        timer.cancelled = true;
      };
    },
  });
  const listen = () => {
    const seen: Array<CallAudioState & { microphone: MicrophoneHolder }> = [];
    const heard: Uint8Array[] = [];
    const member = session.attach({
      status: (state, microphone) => seen.push({ ...state, microphone }),
      ear: (pcm) => heard.push(pcm),
    });
    return { member, seen, heard, last: () => seen[seen.length - 1] };
  };
  const runTimer = (): number => {
    const timer = timers.find((t) => !t.cancelled);
    if (!timer) throw new Error("no timer pending");
    timer.cancelled = true;
    timer.task();
    return timer.ms;
  };
  const graph = (): FakeGraph => {
    const last = graphs[graphs.length - 1];
    if (!last) throw new Error("not connected");
    return last;
  };
  return { session, graphs, graph, timers, listen, runTimer };
}

describe("classifyHeadsetObject", () => {
  test("the phone's source is the far end, its sink our microphone, and the address comes from the name", () => {
    expect(classifyHeadsetObject(SOURCE)).toEqual({
      role: "source",
      address: ADDRESS,
      name: "bluez_input.E8_D5_2B_3D_EA_9A.0",
    });
    expect(classifyHeadsetObject(SINK)).toEqual({
      role: "sink",
      address: ADDRESS,
      name: "bluez_output.E8_D5_2B_3D_EA_9A.1",
    });
    expect(classifyHeadsetObject(PHONE)).toEqual({ role: "device", address: ADDRESS, name: "" });
  });

  test("ignores everything that is not a Bluetooth peer", () => {
    const speakers = { "node.name": "alsa_output.pci-0000_00_1f.3.analog-stereo", "media.class": "Audio/Sink" };
    expect(classifyHeadsetObject({ id: 1, kind: "node", props: speakers })).toBeUndefined();
    expect(classifyHeadsetObject({ id: 2, kind: "device", props: { "device.api": "alsa" } })).toBeUndefined();
    // our own streams show up in the registry too
    expect(
      classifyHeadsetObject({ id: 3, kind: "node", props: { "node.name": "webscrcpy-call-ear" } }),
    ).toBeUndefined();
  });
});

describe("CallAudioSession", () => {
  test("reports why the daemon cannot be reached and keeps trying, more slowly", () => {
    const { session, listen, runTimer } = setup({ failConnects: 2 });
    session.start();
    const { last } = listen();
    expect(last()).toMatchObject({ available: false, message: "the daemon is not reachable", link: null });
    const first = runTimer();
    expect(last()?.available).toBe(false);
    const second = runTimer();
    expect(second).toBeGreaterThan(first);
    expect(last()).toMatchObject({ available: true, link: null, call: false });
  });

  test("is unavailable until the daemon has answered, and a daemon that never does is retried", () => {
    const { session, graphs, graph, listen, runTimer } = setup({ slow: true });
    session.start();
    const { last } = listen();
    expect(last()?.available).toBe(false);
    graph().listener.ready("1.4.2");
    expect(last()).toMatchObject({ available: true, link: null, call: false });

    graph().listener.lost("the PipeWire daemon is not reachable");
    expect(last()).toMatchObject({ available: false, message: "the PipeWire daemon is not reachable" });
    expect(graph().closed).toBe(true);
    runTimer();
    expect(graphs).toHaveLength(2);
  });

  test("a connected phone is a link; its audio nodes are a call", () => {
    const { session, graph, listen } = setup();
    session.start();
    const { last } = listen();
    graph().listener.added(PHONE);
    expect(last()).toMatchObject({ link: ADDRESS, call: false });
    graph().listener.added(SOURCE);
    expect(graph().captures).toHaveLength(0);
    graph().listener.added(SINK);
    expect(last()).toMatchObject({ link: ADDRESS, call: true });
    expect(graph().captures[0]?.target).toBe("bluez_input.E8_D5_2B_3D_EA_9A.0");
    expect(graph().playbacks[0]?.target).toBe("bluez_output.E8_D5_2B_3D_EA_9A.1");

    graph().listener.removed(SOURCE.id);
    expect(last()).toMatchObject({ link: ADDRESS, call: false });
    expect(graph().captures[0]?.closed).toBe(true);
    expect(graph().playbacks[0]?.closed).toBe(true);
    graph().listener.removed(SINK.id);
    graph().listener.removed(PHONE.id);
    expect(last()).toMatchObject({ link: null, call: false });
  });

  test("the streams move when the nodes they were opened for are replaced", () => {
    const { session, graph, listen } = setup();
    session.start();
    const { last } = listen();
    graph().listener.added(SOURCE);
    graph().listener.added(SINK);
    // the same phone's source again, under the same name, before the old one is taken away
    graph().listener.added({ ...SOURCE, id: 90 });
    expect(graph().captures).toHaveLength(1);
    graph().listener.removed(SOURCE.id);
    expect(graph().captures[0]?.closed).toBe(true);
    expect(graph().playbacks[0]?.closed).toBe(true);
    expect(graph().captures).toHaveLength(2);
    expect(graph().captures[1]?.closed).toBe(false);
    expect(last()?.call).toBe(true);
  });

  test("a second phone's call is taken up when the first one's ends, and the link says whose it is", () => {
    const other = "AA:BB:CC:DD:EE:FF";
    const { session, graph, listen } = setup();
    session.start();
    const { last } = listen();
    graph().listener.added(SOURCE);
    graph().listener.added(SINK);
    graph().listener.added({ id: 80, kind: "node", props: { "node.name": "bluez_input.AA_BB_CC_DD_EE_FF.0" } });
    graph().listener.added({ id: 81, kind: "node", props: { "node.name": "bluez_output.AA_BB_CC_DD_EE_FF.1" } });
    expect(graph().captures).toHaveLength(1);
    expect(last()).toMatchObject({ link: ADDRESS, call: true });

    // the first phone's sink lingers; its call is over all the same
    graph().listener.removed(SOURCE.id);
    expect(graph().playbacks[0]?.closed).toBe(true);
    expect(graph().captures[1]?.target).toBe("bluez_input.AA_BB_CC_DD_EE_FF.0");
    expect(graph().playbacks[1]?.target).toBe("bluez_output.AA_BB_CC_DD_EE_FF.1");
    expect(last()).toMatchObject({ link: other, call: true });
  });

  test("the far end reaches only those who joined", () => {
    const { session, graph, listen } = setup();
    session.start();
    const joined = listen();
    const watching = listen();
    graph().listener.added(SOURCE);
    graph().listener.added(SINK);
    joined.member.join();
    const pcm = Uint8Array.of(1, 2, 3, 4);
    graph().captures[0]?.onPcm(pcm);
    expect(joined.heard).toEqual([pcm]);
    expect(watching.heard).toEqual([]);
    joined.member.leave();
    graph().captures[0]?.onPcm(pcm);
    expect(joined.heard).toHaveLength(1);
  });

  test("the first to talk holds the microphone until it leaves", () => {
    const { session, graph, listen } = setup();
    session.start();
    const alice = listen();
    const bob = listen();
    graph().listener.added(SOURCE);
    graph().listener.added(SINK);
    const written = (): Uint8Array[] => graph().playbacks[0]?.written ?? [];

    // not joined: not a talker
    alice.member.microphone(Uint8Array.of(9, 9));
    expect(written()).toEqual([]);
    expect(alice.last()?.microphone).toBe("free");

    alice.member.join();
    bob.member.join();
    alice.member.microphone(Uint8Array.of(1, 1));
    bob.member.microphone(Uint8Array.of(2, 2));
    expect(written()).toEqual([Uint8Array.of(1, 1)]);
    expect(alice.last()?.microphone).toBe("yours");
    expect(bob.last()?.microphone).toBe("taken");

    alice.member.close();
    expect(bob.last()?.microphone).toBe("free");
    bob.member.microphone(Uint8Array.of(3, 3));
    expect(written()).toEqual([Uint8Array.of(1, 1), Uint8Array.of(3, 3)]);
    expect(bob.last()?.microphone).toBe("yours");
  });

  test("another browser in the call can take the microphone, and the one who had it is told", () => {
    const { session, graph, listen } = setup();
    session.start();
    const alice = listen();
    const bob = listen();
    const watching = listen();
    graph().listener.added(SOURCE);
    graph().listener.added(SINK);
    const written = (): Uint8Array[] => graph().playbacks[0]?.written ?? [];
    alice.member.join();
    bob.member.join();
    alice.member.microphone(Uint8Array.of(1, 1));

    // only from inside the call
    watching.member.take();
    expect(alice.last()?.microphone).toBe("yours");

    bob.member.take();
    expect(bob.last()?.microphone).toBe("yours");
    expect(alice.last()?.microphone).toBe("taken");
    alice.member.microphone(Uint8Array.of(2, 2));
    bob.member.microphone(Uint8Array.of(3, 3));
    expect(written()).toEqual([Uint8Array.of(1, 1), Uint8Array.of(3, 3)]);

    // and back
    alice.member.take();
    expect(alice.last()?.microphone).toBe("yours");
    expect(bob.last()?.microphone).toBe("taken");
  });

  test("a stream that ends while the nodes are still there is opened again", () => {
    const { session, graph, listen, runTimer } = setup();
    session.start();
    const { last } = listen();
    graph().listener.added(SOURCE);
    graph().listener.added(SINK);
    graph().captures[0]?.onEnd("the audio stream failed");
    expect(last()?.call).toBe(false);
    expect(graph().playbacks[0]?.closed).toBe(true);
    runTimer();
    expect(graph().captures).toHaveLength(2);
    expect(last()?.call).toBe(true);
  });

  test("a stream that cannot be opened leaves no half-open call", () => {
    const { session, graph, listen, runTimer } = setup();
    session.start();
    const { last } = listen();
    graph().failStreams = true;
    graph().listener.added(SOURCE);
    graph().listener.added(SINK);
    expect(last()?.call).toBe(false);
    graph().failStreams = false;
    runTimer();
    expect(last()?.call).toBe(true);
  });

  test("losing the daemon closes the graph, says so, and reconnects from scratch", () => {
    const { session, graphs, graph, listen, runTimer } = setup();
    session.start();
    const { last } = listen();
    graph().listener.added(PHONE);
    graph().listener.added(SOURCE);
    graph().listener.added(SINK);
    const lostGraph = graph();
    lostGraph.listener.lost("connection error");
    expect(lostGraph.closed).toBe(true);
    expect(lostGraph.captures[0]?.closed).toBe(true);
    expect(last()).toMatchObject({ available: false, message: "connection error", link: null, call: false });
    // a stream of the lost graph reporting its end late must not disturb the reconnect
    lostGraph.captures[0]?.onEnd('"bluez_input.E8_D5_2B_3D_EA_9A.0" went away');
    runTimer();
    expect(graphs).toHaveLength(2);
    // the new connection announces its own objects; nothing is remembered from the old one
    expect(last()).toMatchObject({ available: true, link: null, call: false });
  });

  test("stop closes the streams and the graph and cancels the pending reconnect", () => {
    const { session, graph, timers } = setup();
    session.start();
    graph().listener.added(SOURCE);
    graph().listener.added(SINK);
    session.stop();
    expect(graph().closed).toBe(true);
    expect(graph().captures[0]?.closed).toBe(true);
    expect(timers.every((timer) => timer.cancelled)).toBe(true);
  });
});
