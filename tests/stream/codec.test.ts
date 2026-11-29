import { describe, expect, test } from "bun:test";
import {
  annexBToLengthPrefixed,
  av1CodecStringFromAv1C,
  buildAvcC,
  buildConfigFromPacket,
  findSequenceHeaderObu,
  h264CodecString,
  h265CodecString,
  parseH264Sps,
  parseH265Sps,
  pickEncoder,
  selectCodec,
  splitAnnexB,
  stripEmulationPrevention,
} from "../../src/app/stream/codec.ts";
import { buildCodecOptions, buildStreamQuery, looksLikeNoPicture } from "../../src/app/stream/query.ts";

const hex = (s: string): Uint8Array =>
  Uint8Array.from(
    s
      .replace(/\s+/g, "")
      .match(/../g)!
      .map((h) => parseInt(h, 16)),
  );

// x264, High profile level 4.0, 1920x1080 (coded 1088 with bottom crop)
const SPS_1080P = hex("67 64 00 28 AC D9 40 78 02 27 E5 C0 44 00 00 03 00 04 00 00 03 00 F0 3C 60 C6 58");
const PPS = hex("68 EB E3 CB 22 C0");
// x265 Main profile 1280x720
const HEVC_SPS = hex(
  "42 01 01 01 60 00 00 03 00 90 00 00 03 00 00 03 00 5D A0 02 80 80 2D 16 59 59 A4 93 2B C0 5A 70 80 00 01 F4 80 00 3A 98 04",
);

describe("codec preference selection", () => {
  const all = { h264: true, h265: true, av1: true, vp8: true, vp9: true } as const;

  test("prefers h265 when browser and device both support it, hardware encoder first", () => {
    const encoders = ["c2.android.hevc.encoder", "OMX.qcom.video.encoder.hevc", "OMX.qcom.video.encoder.avc"];
    expect(selectCodec(all, encoders)).toEqual({ codec: "h265", encoder: "OMX.qcom.video.encoder.hevc" });
  });

  test("skips codecs the device cannot encode", () => {
    expect(selectCodec(all, ["c2.android.avc.encoder"])).toEqual({ codec: "h264", encoder: "c2.android.avc.encoder" });
  });

  test("honours a definite browser false", () => {
    expect(selectCodec({ ...all, h265: false }, ["OMX.qcom.video.encoder.hevc", "OMX.qcom.video.encoder.avc"])).toEqual(
      {
        codec: "h264",
        encoder: "OMX.qcom.video.encoder.avc",
      },
    );
  });

  test("undefined browser answers are not taken as yes; falls back to h264 without encoder", () => {
    expect(
      selectCodec({ h264: undefined, h265: undefined, av1: undefined, vp8: undefined, vp9: undefined }, []),
    ).toEqual({
      codec: "h264",
    });
  });

  test("without device info picks the first browser-supported codec", () => {
    expect(selectCodec({ ...all, h265: false }, undefined)).toEqual({ codec: "h264" });
  });

  test("pickEncoder prefers hardware", () => {
    expect(pickEncoder(["c2.android.avc.encoder", "c2.exynos.h264.encoder"], "h264")).toBe("c2.exynos.h264.encoder");
    expect(pickEncoder(["c2.android.avc.encoder"], "h265")).toBeUndefined();
  });
});

describe("Annex-B helpers", () => {
  test("splitAnnexB handles 3- and 4-byte start codes", () => {
    const nalus = splitAnnexB(hex("00 00 00 01 67 AA 00 00 01 68 BB"));
    expect(nalus.map((n) => Array.from(n))).toEqual([
      [0x67, 0xaa],
      [0x68, 0xbb],
    ]);
  });
  test("annexBToLengthPrefixed re-frames 3- and 4-byte start codes as u32 BE lengths", () => {
    const out = annexBToLengthPrefixed(hex("00 00 00 01 65 AA BB 00 00 01 41 CC"));
    expect(Array.from(out)).toEqual([0, 0, 0, 3, 0x65, 0xaa, 0xbb, 0, 0, 0, 2, 0x41, 0xcc]);
  });
  test("annexBToLengthPrefixed drops trailing zero bytes before start codes and at the end", () => {
    const out = annexBToLengthPrefixed(hex("00 00 00 01 65 AA 00 00 00 00 01 41 CC 00 00"));
    expect(Array.from(out)).toEqual([0, 0, 0, 2, 0x65, 0xaa, 0, 0, 0, 2, 0x41, 0xcc]);
  });
  test("annexBToLengthPrefixed leaves data without start codes untouched", () => {
    const raw = hex("00 00 00 05 65 AA BB CC DD");
    expect(annexBToLengthPrefixed(raw)).toBe(raw);
  });
  test("annexBToLengthPrefixed drops a NAL that is only zero bytes", () => {
    const out = annexBToLengthPrefixed(hex("00 00 00 01 65 AA 00 00 01 00 00"));
    expect(Array.from(out)).toEqual([0, 0, 0, 2, 0x65, 0xaa]);
    expect(Array.from(annexBToLengthPrefixed(hex("00 00 00 01 65 AA 00 00 00 01")))).toEqual([0, 0, 0, 2, 0x65, 0xaa]);
  });
  test("annexBToLengthPrefixed gives the same framing for 4-byte-only, 3-byte and mixed start codes", () => {
    // payloads include 00 00 03 escapes, 00 00 02 and a lone 01 to exercise the scanner
    const nalus = [
      hex("67 64 00 28 AC 00 00 03 00 04"),
      hex("68 EB E3 CB 22 C0"),
      hex("65 88 00 00 02 01 00 01 FF"),
      hex("41"),
    ];
    const frame = (codes: readonly string[]): Uint8Array =>
      Uint8Array.from(nalus.flatMap((nal, i) => [...hex(codes[i % codes.length] ?? ""), ...nal]));
    const expected = nalus.flatMap((nal) => [0, 0, 0, nal.length, ...nal]);
    const four = frame(["00 00 00 01"]);
    const fourBefore = Array.from(four);
    expect(Array.from(annexBToLengthPrefixed(four))).toEqual(expected);
    expect(Array.from(four)).toEqual(fourBefore); // input is not rewritten in place
    expect(Array.from(annexBToLengthPrefixed(frame(["00 00 01"])))).toEqual(expected);
    expect(Array.from(annexBToLengthPrefixed(frame(["00 00 00 01", "00 00 01"])))).toEqual(expected);
    expect(Array.from(annexBToLengthPrefixed(frame(["00 00 00 01", "00 00 00 00 01"])))).toEqual(expected);
  });
  test("stripEmulationPrevention removes 00 00 03 escapes", () => {
    expect(Array.from(stripEmulationPrevention(hex("00 00 03 01 00 00 03 00 03")))).toEqual([0, 0, 1, 0, 0, 0, 3]);
  });
});

describe("AV1", () => {
  // captured from an Android 14 emulator
  const AV1C = hex("81 05 0C 00");
  // temporal delimiter, then the first bytes of the 14-byte sequence header OBU
  const KEYFRAME_HEAD = hex("12 00 0A 0E 00 00 00 2C D4 7F 3F C0");
  test("config packet that is a bare av1C record yields codec string, session size and the record", () => {
    const built = buildConfigFromPacket("av1", AV1C, 1080, 2400);
    expect(built?.config.codec).toBe("av01.0.05M.08");
    expect(built?.config.codedWidth).toBe(1080);
    expect(built?.config.codedHeight).toBe(2400);
    expect(built?.config.description).toEqual(AV1C);
  });
  test("av1C fields map to profile, level, tier and bit depth", () => {
    expect(av1CodecStringFromAv1C(hex("81 2D CC 00"))).toBe("av01.1.13H.10");
    expect(av1CodecStringFromAv1C(hex("81 48 6C 00"))).toBe("av01.2.08M.12");
    expect(av1CodecStringFromAv1C(hex("81 05 0C"))).toBeNull();
    expect(av1CodecStringFromAv1C(KEYFRAME_HEAD)).toBeNull();
  });
  test("sequence header is found behind the temporal delimiter of a keyframe", () => {
    // the capture is cut short: pad the sequence header to its declared size, then a frame OBU
    const keyframe = Uint8Array.of(...KEYFRAME_HEAD, 1, 2, 3, 4, 5, 6, 0x32, 0x01, 0xff);
    const obu = findSequenceHeaderObu(keyframe);
    expect(obu && Array.from(obu)).toEqual(Array.from(keyframe.subarray(2, 18)));
    expect(findSequenceHeaderObu(KEYFRAME_HEAD)).toBeNull();
  });
});

describe("H.264", () => {
  test("parses profile/level and crop from a real SPS", () => {
    const sps = parseH264Sps(SPS_1080P);
    expect(sps.profileIdc).toBe(100);
    expect(sps.levelIdc).toBe(40);
    expect(sps.codedWidth).toBe(1920);
    expect(sps.codedHeight).toBe(1088);
    expect(sps.displayHeight).toBe(1080);
    expect(h264CodecString(sps)).toBe("avc1.640028");
  });

  test("avcC layout", () => {
    const sps = parseH264Sps(SPS_1080P);
    const avcc = buildAvcC(sps, [SPS_1080P], [PPS]);
    expect(Array.from(avcc.subarray(0, 6))).toEqual([1, 100, 0, 40, 0xff, 0xe1]);
    expect(avcc[6]! * 256 + avcc[7]!).toBe(SPS_1080P.length);
    const ppsCountAt = 8 + SPS_1080P.length;
    expect(avcc[ppsCountAt]).toBe(1);
    expect(avcc.length).toBe(ppsCountAt + 1 + 2 + PPS.length);
  });

  test("buildConfigFromPacket yields description and display size", () => {
    const packet = new Uint8Array([0, 0, 0, 1, ...SPS_1080P, 0, 0, 0, 1, ...PPS]);
    const built = buildConfigFromPacket("h264", packet, 1920, 1080);
    expect(built).not.toBeNull();
    expect(built!.config.codec).toBe("avc1.640028");
    expect(built!.config.codedHeight).toBe(1088);
    expect(built!.displayHeight).toBe(1080);
    expect(built!.config.description).toBeInstanceOf(Uint8Array);
  });

  test("vp8/vp9 never build from a packet", () => {
    expect(buildConfigFromPacket("vp9", new Uint8Array(12), 1, 1)).toBeNull();
  });
});

describe("H.265", () => {
  test("parses PTL and dimensions and builds the Annex-E codec string", () => {
    const sps = parseH265Sps(HEVC_SPS);
    expect(sps.profileIdc).toBe(1);
    expect(sps.levelIdc).toBe(93);
    expect(sps.codedWidth).toBe(1280);
    expect(sps.codedHeight).toBe(720);
    expect(h265CodecString(sps)).toBe("hev1.1.6.L93.90");
  });
});

describe("stream query", () => {
  test("merges i-frame-interval unless the user set it", () => {
    expect(buildCodecOptions(2, undefined)).toBe("i-frame-interval:int=2");
    expect(buildCodecOptions(2, "profile:int=8")).toBe("i-frame-interval:int=2,profile:int=8");
    expect(buildCodecOptions(2, "i-frame-interval:int=10")).toBe("i-frame-interval:int=10");
    expect(buildCodecOptions(undefined, undefined)).toBeUndefined();
  });

  test("maps settings to StreamQuery and drops invalid encoder names", () => {
    const q = buildStreamQuery(
      "abc123",
      { maxSize: 1280, bitrate: 4_000_000, maxFps: 30, audioEnabled: false, iFrameInterval: 2 },
      "h265",
      "bad name!",
    );
    expect(q).toEqual({
      serial: "abc123",
      videoCodec: "h265",
      audio: "false",
      maxSize: "1280",
      bitrate: "4000000",
      maxFps: "30",
      videoCodecOptions: "i-frame-interval:int=2",
    });
  });
});

describe("looksLikeNoPicture", () => {
  test("relative collapse and absolute floor", () => {
    expect(looksLikeNoPicture(13, 40000)).toBe(true);
    expect(looksLikeNoPicture(13, 0)).toBe(true);
    expect(looksLikeNoPicture(2000, 40000)).toBe(true);
    expect(looksLikeNoPicture(9000, 40000)).toBe(false);
    expect(looksLikeNoPicture(1000, 0)).toBe(false);
  });
});
