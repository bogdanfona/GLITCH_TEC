import { BlurView } from "expo-blur";
import { CameraView, useCameraPermissions } from "expo-camera";
import * as ImageManipulator from "expo-image-manipulator";
import { useRouter } from "expo-router";
import { useCallback, useEffect, useRef, useState } from "react";
import {
    ActivityIndicator,
    Dimensions,
    StyleSheet,
    Text,
    TouchableOpacity,
    View,
} from "react-native";
import Svg, { Path } from "react-native-svg";
import { computeHash, isSamePosterAsync } from "./lib/phash";
import { DrawPath, getAllPosters, PosterEntry } from "./lib/storage";

const { width: SW, height: SH } = Dimensions.get("window");

const FRAME_W = 260;
const FRAME_H = 340;

type GifSticker = { id: string; uri: string; x: number; y: number; size: number; };
type MusicSticker = { id: string; title: string; uri: string; x: number; y: number; size: number; };
type AnnotationPayload = {
  paths: DrawPath[];
  stickers: GifSticker[];
  musicStickers: MusicSticker[];
};

function parseAnnotationPayload(raw: unknown): AnnotationPayload {
  const empty: AnnotationPayload = { paths: [], stickers: [], musicStickers: [] };
  if (!raw) return empty;
  if (typeof raw !== "string") return empty;
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) return { ...empty, paths: parsed as DrawPath[] };
    if (parsed && typeof parsed === "object") {
      return {
        paths: Array.isArray((parsed as any).paths) ? (parsed as any).paths : [],
        stickers: Array.isArray((parsed as any).stickers) ? (parsed as any).stickers : [],
        musicStickers: Array.isArray((parsed as any).musicStickers) ? (parsed as any).musicStickers : [],
      };
    }
    return empty;
  } catch { return empty; }
}

function pathsToD(points: { x: number; y: number }[]): string {
  if (!points || points.length === 0) return "";
  const [first, ...rest] = points;
  return `M ${first.x} ${first.y} ` + rest.map((p) => `L ${p.x} ${p.y}`).join(" ");
}

function scalePathsToFrame(
  paths: DrawPath[],
  frameW: number,
  frameH: number
): DrawPath[] {
  if (!paths || paths.length === 0) return [];
  const allPoints = paths.flatMap((p) => p.points ?? []);
  if (allPoints.length === 0) return paths;

  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const pt of allPoints) {
    if (!isFinite(pt.x) || !isFinite(pt.y)) continue;
    if (pt.x < minX) minX = pt.x;
    if (pt.y < minY) minY = pt.y;
    if (pt.x > maxX) maxX = pt.x;
    if (pt.y > maxY) maxY = pt.y;
  }
  if (!isFinite(minX)) return paths;

  const boxW = Math.max(1, maxX - minX);
  const boxH = Math.max(1, maxY - minY);
  const scale = Math.min(frameW / boxW, frameH / boxH) * 0.9;
  const offsetX = (frameW - boxW * scale) / 2;
  const offsetY = (frameH - boxH * scale) / 2;

  return paths.map((path) => ({
    ...path,
    strokeWidth: (path.strokeWidth ?? 2) * Math.max(0.5, scale * 0.15),
    points: (path.points ?? []).map((pt) => ({
      x: (pt.x - minX) * scale + offsetX,
      y: (pt.y - minY) * scale + offsetY,
    })),
  }));
}

type ARState = "scanning" | "found" | "overlay";

export default function ARScreen() {
  const [permission, requestPermission] = useCameraPermissions();
  const [arState, setArState] = useState<ARState>("scanning");
  const [scanning, setScanning] = useState(false);
  const [foundPoster, setFoundPoster] = useState<PosterEntry | null>(null);
  const [annotation, setAnnotation] = useState<AnnotationPayload>({ paths: [], stickers: [], musicStickers: [] });
  const [scaledPaths, setScaledPaths] = useState<DrawPath[]>([]);
  const cameraRef = useRef<CameraView>(null);
  const scanTimer = useRef<ReturnType<typeof setInterval> | null>(null);
  const router = useRouter();

  const doScan = useCallback(async () => {
    if (!cameraRef.current || scanning) return;
    setScanning(true);

    try {
      const photo = await cameraRef.current.takePictureAsync({
        quality: 0.5,
        base64: false,
      });
      if (!photo?.uri) return;

      // Crop la chenar
      const scaleX = (photo.width ?? SW) / SW;
      const scaleY = (photo.height ?? SH) / SH;
      const cropX = Math.floor(((SW - FRAME_W) / 2) * scaleX);
      const cropY = Math.floor(((SH - FRAME_H) / 2) * scaleY);
      const cropW = Math.floor(FRAME_W * scaleX);
      const cropH = Math.floor(FRAME_H * scaleY);

      const cropped = await ImageManipulator.manipulateAsync(
        photo.uri,
        [{ crop: { originX: cropX, originY: cropY, width: cropW, height: cropH } }],
        { compress: 0.5, format: ImageManipulator.SaveFormat.JPEG }
      );

      const hash = await computeHash(cropped.uri);
      const allPosters = await getAllPosters();

      for (const poster of allPosters) {
        const same = await isSamePosterAsync(poster.hash, hash);
        if (same) {
          const payload = parseAnnotationPayload(poster.drawingData);
          const scaled = scalePathsToFrame(payload.paths, FRAME_W, FRAME_H);
          setFoundPoster(poster);
          setAnnotation(payload);
          setScaledPaths(scaled);
          setArState("found");
          if (scanTimer.current) clearInterval(scanTimer.current);
          break;
        }
      }
    } catch (e) {
      console.log("AR scan error:", e);
    } finally {
      setScanning(false);
    }
  }, [scanning]);

  // Scanare automată la fiecare 2 secunde
  useEffect(() => {
    if (arState !== "scanning") return;

    scanTimer.current = setInterval(() => {
      doScan();
    }, 2000);

    return () => {
      if (scanTimer.current) clearInterval(scanTimer.current);
    };
  }, [arState, doScan]);

  const handleShowOverlay = useCallback(() => {
    setArState("overlay");
  }, []);

  const handleRescan = useCallback(() => {
    setFoundPoster(null);
    setAnnotation({ paths: [], stickers: [], musicStickers: [] });
    setScaledPaths([]);
    setArState("scanning");
  }, []);

  if (!permission) return (
    <View style={styles.center}>
      <ActivityIndicator size="large" color="#007AFF" />
    </View>
  );

  if (!permission.granted) return (
    <View style={styles.center}>
      <Text style={styles.permText}>Camera e necesară pentru AR.</Text>
      <TouchableOpacity style={styles.permBtn} onPress={requestPermission}>
        <Text style={styles.permBtnText}>Acordă permisiune</Text>
      </TouchableOpacity>
    </View>
  );

  return (
    <View style={styles.root}>
      <CameraView ref={cameraRef} style={StyleSheet.absoluteFill} facing="back" />

      {/* Overlay întunecat cu chenar */}
      <View style={styles.overlayTop} />
      <View style={styles.overlayMiddle}>
        <View style={styles.overlaySide} />

        {/* Chenar + adnotări AR */}
        <View style={styles.frame}>
          <View style={[styles.corner, styles.topLeft]} />
          <View style={[styles.corner, styles.topRight]} />
          <View style={[styles.corner, styles.bottomLeft]} />
          <View style={[styles.corner, styles.bottomRight]} />

          {/* Adnotările suprapuse fix pe afiș */}
          {arState === "overlay" && scaledPaths.length > 0 && (
            <View style={StyleSheet.absoluteFill} pointerEvents="none">
              <Svg width={FRAME_W} height={FRAME_H}>
                {scaledPaths.map((path, idx) => (
                  <Path
                    key={idx}
                    d={pathsToD(path.points)}
                    stroke={path.color}
                    strokeWidth={path.strokeWidth}
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    fill="none"
                    opacity={0.9}
                  />
                ))}
              </Svg>
            </View>
          )}

          {/* Stickere GIF suprapuse */}
          {arState === "overlay" && annotation.stickers.map((sticker) => {
            const sizePx = Math.max(30, sticker.size * FRAME_W);
            const left = sticker.x * FRAME_W - sizePx / 2;
            const top = sticker.y * FRAME_H - sizePx / 2;
            return (
              <View
                key={sticker.id}
                style={{ position: "absolute", left, top, width: sizePx, height: sizePx }}
              >
                <Text style={{ fontSize: sizePx * 0.8, textAlign: "center" }}>🎨</Text>
              </View>
            );
          })}

          {/* Indicator de scanare */}
          {arState === "scanning" && (
            <View style={styles.scanIndicator}>
              {scanning
                ? <ActivityIndicator color="#007AFF" size="small" />
                : <View style={styles.scanDot} />
              }
            </View>
          )}
        </View>

        <View style={styles.overlaySide} />
      </View>
      <View style={styles.overlayBottom} />

      {/* Header */}
      <View style={styles.header}>
        <TouchableOpacity style={styles.backBtn} onPress={() => router.back()}>
          <Text style={styles.backBtnText}>← Înapoi</Text>
        </TouchableOpacity>
        <View style={styles.headerCenter}>
          <Text style={styles.headerTitle}>AR_MODE</Text>
          <Text style={styles.headerSub}>
            {arState === "scanning" ? "Caută afiș..." :
             arState === "found" ? `Găsit: ${foundPoster?.title}` :
             "Overlay activ"}
          </Text>
        </View>
      </View>

      {/* Bottom panel */}
      <View style={styles.bottomPanel}>
        <BlurView intensity={90} tint="dark" style={styles.bottomBlur}>
          {arState === "scanning" && (
            <View style={styles.bottomContent}>
              <Text style={styles.bottomText}>
                Pointează camera spre un afiș scanat anterior
              </Text>
              <View style={styles.statusRow}>
                <View style={[styles.statusDot, scanning && styles.statusDotActive]} />
                <Text style={styles.statusText}>
                  {scanning ? "Analizez..." : "În așteptare..."}
                </Text>
              </View>
            </View>
          )}

          {arState === "found" && (
            <View style={styles.bottomContent}>
              <Text style={styles.foundTitle}>✓ AFIȘ RECUNOSCUT</Text>
              <Text style={styles.foundSubtitle}>{foundPoster?.title}</Text>
              <View style={styles.foundActions}>
                <TouchableOpacity style={styles.overlayBtn} onPress={handleShowOverlay}>
                  <Text style={styles.overlayBtnText}>ARATĂ ADNOTĂRILE</Text>
                </TouchableOpacity>
                <TouchableOpacity style={styles.rescanBtn} onPress={handleRescan}>
                  <Text style={styles.rescanBtnText}>RESCANNER</Text>
                </TouchableOpacity>
              </View>
            </View>
          )}

          {arState === "overlay" && (
            <View style={styles.bottomContent}>
              <Text style={styles.foundTitle}>AR OVERLAY ACTIV</Text>
              <Text style={styles.foundSubtitle}>
                {scaledPaths.length} path-uri · {annotation.stickers.length} stickere
              </Text>
              <TouchableOpacity style={styles.rescanBtn} onPress={handleRescan}>
                <Text style={styles.rescanBtnText}>SCANEAZĂ ALT AFIȘ</Text>
              </TouchableOpacity>
            </View>
          )}
        </BlurView>
      </View>
    </View>
  );
}

const CORNER_SIZE = 24;
const CORNER_THICKNESS = 3;
const OVERLAY_COLOR = "rgba(0,0,0,0.55)";

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: "#000" },
  center: { flex: 1, alignItems: "center", justifyContent: "center", backgroundColor: "#0f0f0f", padding: 24 },
  permText: { color: "#ccc", textAlign: "center", marginBottom: 16, fontSize: 15 },
  permBtn: { backgroundColor: "#007AFF", paddingHorizontal: 24, paddingVertical: 12, borderRadius: 10 },
  permBtnText: { color: "#fff", fontWeight: "700", fontSize: 15 },

  // Overlay
  overlayTop: { position: "absolute", top: 0, left: 0, right: 0, height: (SH - FRAME_H) / 2, backgroundColor: OVERLAY_COLOR },
  overlayMiddle: { position: "absolute", top: (SH - FRAME_H) / 2, left: 0, right: 0, height: FRAME_H, flexDirection: "row" },
  overlaySide: { flex: 1, backgroundColor: OVERLAY_COLOR },
  overlayBottom: { position: "absolute", bottom: 0, left: 0, right: 0, top: (SH - FRAME_H) / 2 + FRAME_H, backgroundColor: OVERLAY_COLOR },

  // Frame
  frame: { width: FRAME_W, height: FRAME_H, position: "relative", alignItems: "center", justifyContent: "center" },
  corner: { position: "absolute", width: CORNER_SIZE, height: CORNER_SIZE, borderColor: "#007AFF" },
  topLeft: { top: 0, left: 0, borderTopWidth: CORNER_THICKNESS, borderLeftWidth: CORNER_THICKNESS },
  topRight: { top: 0, right: 0, borderTopWidth: CORNER_THICKNESS, borderRightWidth: CORNER_THICKNESS },
  bottomLeft: { bottom: 0, left: 0, borderBottomWidth: CORNER_THICKNESS, borderLeftWidth: CORNER_THICKNESS },
  bottomRight: { bottom: 0, right: 0, borderBottomWidth: CORNER_THICKNESS, borderRightWidth: CORNER_THICKNESS },

  scanIndicator: { alignItems: "center", justifyContent: "center" },
  scanDot: { width: 8, height: 8, borderRadius: 4, backgroundColor: "#007AFF" },

  // Header
  header: {
    position: "absolute", top: 0, left: 0, right: 0,
    paddingTop: 55, paddingBottom: 12, paddingHorizontal: 16,
    flexDirection: "row", alignItems: "center",
  },
  backBtn: { padding: 8, backgroundColor: "rgba(0,0,0,0.5)", borderRadius: 8 },
  backBtnText: { color: "#007AFF", fontSize: 14, fontWeight: "600" },
  headerCenter: { flex: 1, alignItems: "center" },
  headerTitle: { color: "#007AFF", fontSize: 14, fontWeight: "bold", letterSpacing: 2 },
  headerSub: { color: "rgba(255,255,255,0.7)", fontSize: 11, marginTop: 2 },

  // Bottom panel
  bottomPanel: { position: "absolute", bottom: 0, left: 0, right: 0 },
  bottomBlur: { paddingBottom: 34, overflow: "hidden" },
  bottomContent: { padding: 20, alignItems: "center" },
  bottomText: { color: "rgba(255,255,255,0.7)", fontSize: 13, textAlign: "center", marginBottom: 12 },
  statusRow: { flexDirection: "row", alignItems: "center", gap: 8 },
  statusDot: { width: 8, height: 8, borderRadius: 4, backgroundColor: "#555" },
  statusDotActive: { backgroundColor: "#007AFF" },
  statusText: { color: "#555", fontSize: 12 },

  foundTitle: { color: "#00FF78", fontSize: 16, fontWeight: "bold", letterSpacing: 2, marginBottom: 4 },
  foundSubtitle: { color: "rgba(255,255,255,0.6)", fontSize: 12, marginBottom: 16 },
  foundActions: { flexDirection: "row", gap: 12, width: "100%" },
  overlayBtn: {
    flex: 1, backgroundColor: "#007AFF",
    paddingVertical: 14, borderRadius: 12, alignItems: "center",
  },
  overlayBtnText: { color: "#fff", fontWeight: "bold", fontSize: 12, letterSpacing: 1 },
  rescanBtn: {
    flex: 1, borderWidth: 1, borderColor: "rgba(255,255,255,0.25)",
    paddingVertical: 14, borderRadius: 12, alignItems: "center",
    backgroundColor: "rgba(255,255,255,0.06)",
  },
  rescanBtnText: { color: "#fff", fontWeight: "bold", fontSize: 12, letterSpacing: 1 },
});