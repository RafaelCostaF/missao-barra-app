// Mapa no Android sem Google (sem chave paga): MapLibre (SDK de mapas aberto mais adotado) com mapas do
// OpenStreetMap servidos pelo OpenFreeMap (gratuito, sem chave, sem cadastro).
// Implementa só o pedaço da API do react-native-maps que o app usa (MapView/Marker/Polyline), igual ao
// web/maps-stub.js — assim as telas não mudam. iPhone continua no Apple Maps (react-native-maps).
import {
  createContext, forwardRef, useCallback, useContext, useEffect, useId, useImperativeHandle, useMemo, useRef, useState,
  type ReactNode,
} from 'react';
import { Pressable, StyleSheet, Text, View, type StyleProp, type ViewStyle } from 'react-native';
import {
  Camera, GeoJSONSource, Layer, LocationManager, Map as MLMap, UserLocation, ViewAnnotation,
  type CameraRef, type GeolocationPosition, type ViewAnnotationRef,
} from '@maplibre/maplibre-react-native';
import { useAppActive } from '@/hooks/useAppActive';
import { MAP_STYLE } from './style';

type LatLng = { latitude: number; longitude: number };
type Region = LatLng & { latitudeDelta: number; longitudeDelta: number };
type Padding = { top?: number; right?: number; bottom?: number; left?: number };
type CoordEvent = { nativeEvent: { coordinate: LatLng } };

const lngLat = (c: LatLng): [number, number] => [c.longitude, c.latitude];
/**
 * Zoom do react-native-maps (blocos de 256 px, Google/Apple) → MapLibre (blocos de 512 px): mesma escala = z − 1.
 * Assim os números já usados no app (ex.: 17 no modo corrida) mostram o mesmo nível de detalhe.
 */
const toML = (z: number) => z - 1;
const zoomOfDelta = (d: number) => toML(Math.max(3, Math.min(19, Math.log2(360 / Math.max(d, 1e-5)))));

type Selected = { title: string; description?: string; onCalloutPress?: () => void } | null;
const Ctx = createContext<{ select: (s: Selected) => void }>({ select: () => undefined });

export interface MapViewProps {
  style?: StyleProp<ViewStyle>;
  children?: ReactNode;
  initialRegion?: Region;
  showsUserLocation?: boolean;
  onUserLocationChange?: (e: { nativeEvent: { coordinate?: LatLng & { heading?: number | null; speed?: number | null } } }) => void;
  onPanDrag?: () => void;
  onLongPress?: (e: CoordEvent) => void;
  mapPadding?: Padding;
  rotateEnabled?: boolean;
  pitchEnabled?: boolean;
}

export interface MapViewRef {
  animateCamera(cam: { center?: LatLng; zoom?: number; heading?: number; pitch?: number }, o?: { duration?: number }): void;
  animateToRegion(r: Region, duration?: number): void;
  fitToCoordinates(pts: LatLng[], o?: { edgePadding?: Padding; animated?: boolean }): void;
}

const MapView = forwardRef<MapViewRef, MapViewProps>(function MapView(props, ref) {
  const { style, children, initialRegion, showsUserLocation, mapPadding, rotateEnabled, pitchEnabled } = props;
  const cam = useRef<CameraRef>(null);
  const cb = useRef(props);
  useEffect(() => { cb.current = props; });
  const [selected, setSelected] = useState<Selected>(null);
  const active = useAppActive();

  useImperativeHandle(ref, () => ({
    animateCamera(c, o) {
      if (!c.center) return;
      cam.current?.easeTo({ center: lngLat(c.center), ...(c.zoom != null && { zoom: toML(c.zoom) }), bearing: c.heading ?? 0, pitch: c.pitch ?? 0, duration: o?.duration ?? 500 });
    },
    animateToRegion(r, d) {
      cam.current?.easeTo({ center: lngLat(r), zoom: zoomOfDelta(r.longitudeDelta || r.latitudeDelta), duration: d ?? 0 });
    },
    fitToCoordinates(pts, o) {
      if (!pts.length) return;
      const lats = pts.map((p) => p.latitude), lngs = pts.map((p) => p.longitude);
      const e = o?.edgePadding ?? {};
      cam.current?.fitBounds([Math.min(...lngs), Math.min(...lats), Math.max(...lngs), Math.max(...lats)], {
        padding: { top: e.top ?? 30, right: e.right ?? 30, bottom: e.bottom ?? 30, left: e.left ?? 30 },
        duration: o?.animated === false ? 0 : 500,
      });
    },
  }), []);

  // Posição do aparelho para onUserLocationChange — só com o app na tela (em 2º plano o GPS do app é o da task).
  const onPos = useCallback((p: GeolocationPosition) => {
    cb.current.onUserLocationChange?.({ nativeEvent: { coordinate: { latitude: p.coords.latitude, longitude: p.coords.longitude, heading: p.coords.heading, speed: p.coords.speed } } });
  }, []);
  const wantsUser = Boolean(showsUserLocation && active);
  useEffect(() => {
    if (!wantsUser) return;
    LocationManager.addListener(onPos);
    return () => LocationManager.removeListener(onPos);
  }, [wantsUser, onPos]);

  const ctx = useMemo(() => ({ select: setSelected }), []);
  return (
    <View style={[{ overflow: 'hidden' }, style]}>
      <MLMap
        style={StyleSheet.absoluteFill}
        mapStyle={MAP_STYLE}
        contentInset={mapPadding}
        touchRotate={rotateEnabled !== false}
        touchPitch={pitchEnabled !== false}
        logo={false}
        compass={false}
        attribution
        onPress={() => setSelected(null)}
        onLongPress={(e) => cb.current.onLongPress?.({ nativeEvent: { coordinate: { latitude: e.nativeEvent.lngLat[1], longitude: e.nativeEvent.lngLat[0] } } })}
        onRegionWillChange={(e) => { if (e.nativeEvent.userInteraction) cb.current.onPanDrag?.(); }}
      >
        <Camera ref={cam} initialViewState={initialRegion
          ? { center: lngLat(initialRegion), zoom: zoomOfDelta(initialRegion.longitudeDelta || initialRegion.latitudeDelta) }
          : { center: [-38.44, -12.985], zoom: 11 }} />
        {wantsUser && <UserLocation animated accuracy />}
        <Ctx.Provider value={ctx}>{children}</Ctx.Provider>
      </MLMap>
      {/* Balão do marcador tocado (nome · detalhe · ação), no lugar do callout do Google/Apple. */}
      {selected && (
        <Pressable onPress={() => { selected.onCalloutPress?.(); setSelected(null); }} style={st.callout} accessibilityRole="button">
          <View style={{ flex: 1 }}>
            <Text style={st.calloutTitle} numberOfLines={1}>{selected.title}</Text>
            {!!selected.description && <Text style={st.calloutText} numberOfLines={2}>{selected.description}</Text>}
          </View>
          {selected.onCalloutPress && <Text style={st.calloutAction}>Abrir ›</Text>}
        </Pressable>
      )}
    </View>
  );
});

export interface MarkerProps {
  coordinate: LatLng;
  children?: ReactNode;
  title?: string;
  description?: string;
  pinColor?: string;
  opacity?: number;
  anchor?: { x: number; y: number };
  rotation?: number;
  tappable?: boolean;
  draggable?: boolean;
  onDragEnd?: (e: CoordEvent) => void;
  onCalloutPress?: () => void;
}

export interface MarkerRef {
  showCallout(): void;
  hideCallout(): void;
}

/**
 * Marcador = ViewAnnotation (desenhado como imagem, como `tracksViewChanges=false`: não redesenha a cada quadro).
 * Quando a aparência muda (cor, opacidade, giro da bússola) pede um novo desenho com refresh().
 */
const Marker = forwardRef<MarkerRef, MarkerProps>(function Marker(props, ref) {
  const { coordinate, children, title, description, pinColor, opacity, rotation, tappable, draggable, onDragEnd, onCalloutPress } = props;
  const { select } = useContext(Ctx);
  const ann = useRef<ViewAnnotationRef>(null);
  const id = useId();
  const show = useCallback(() => title && select({ title, description, onCalloutPress }), [title, description, onCalloutPress, select]);
  useImperativeHandle(ref, () => ({ showCallout: () => void show(), hideCallout: () => select(null) }), [show, select]);
  useEffect(() => { ann.current?.refresh(); }, [pinColor, opacity, rotation]);

  return (
    <ViewAnnotation
      ref={ann}
      id={`mk${id}`}
      lngLat={lngLat(coordinate)}
      anchor="center"
      draggable={draggable}
      onPress={tappable === false ? undefined : () => void show()}
      onDragEnd={onDragEnd ? (e) => onDragEnd({ nativeEvent: { coordinate: { latitude: e.nativeEvent.lngLat[1], longitude: e.nativeEvent.lngLat[0] } } }) : undefined}
    >
      <View style={[{ opacity: opacity ?? 1 }, rotation ? { transform: [{ rotate: `${rotation}deg` }] } : null]} collapsable={false}>
        {children ?? <View style={[st.pin, { backgroundColor: pinColor ?? '#C93C05' }]} />}
      </View>
    </ViewAnnotation>
  );
});

export interface PolylineProps {
  coordinates: LatLng[];
  strokeColor?: string;
  strokeWidth?: number;
  lineDashPattern?: number[];
}

function Polyline({ coordinates, strokeColor, strokeWidth, lineDashPattern }: PolylineProps) {
  const id = useId().replace(/[^a-zA-Z0-9]/g, '');
  const width = strokeWidth ?? 4;
  const data = useMemo<GeoJSON.Feature>(() => ({
    type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: coordinates.map(lngLat) },
  }), [coordinates]);
  if (coordinates.length < 2) return null;
  return (
    <GeoJSONSource id={`src${id}`} data={data}>
      <Layer id={`line${id}`} type="line" style={{
        lineColor: strokeColor ?? '#C93C05',
        lineWidth: width,
        lineCap: 'round',
        lineJoin: 'round',
        // Tracejado do react-native-maps é em pixels; no MapLibre, em múltiplos da largura da linha.
        ...(lineDashPattern && { lineDasharray: lineDashPattern.map((v) => v / width) }),
      }} />
    </GeoJSONSource>
  );
}

const st = StyleSheet.create({
  pin: { width: 16, height: 16, borderRadius: 8, borderWidth: 2.5, borderColor: '#FFFFFF' },
  callout: {
    position: 'absolute', left: 12, right: 12, top: 12, flexDirection: 'row', alignItems: 'center', gap: 10,
    backgroundColor: '#FFFFFF', borderRadius: 12, paddingVertical: 10, paddingHorizontal: 14,
    shadowColor: '#000', shadowOpacity: 0.18, shadowRadius: 8, shadowOffset: { width: 0, height: 2 }, elevation: 4,
  },
  calloutTitle: { fontSize: 14, fontWeight: '700', color: '#1D1E22' },
  calloutText: { fontSize: 12.5, color: '#4B4C53' },
  calloutAction: { fontSize: 13, fontWeight: '700', color: '#C93C05' },
});

export default MapView;
export { Marker, Polyline };
