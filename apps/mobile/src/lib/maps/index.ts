// Ponto único de mapas do app.
// - iPhone: Apple Maps (react-native-maps; gratuito, sem chave).
// - Android (build do app): MapLibre + OpenStreetMap (gratuito, sem chave) — ./maplibre.
// - Android no Expo Go: o módulo nativo do MapLibre não existe lá → react-native-maps (o Expo Go traz a própria chave).
// O require fica dentro do if: no Expo Go o código do MapLibre nunca é executado.
import Constants, { ExecutionEnvironment } from 'expo-constants';
import { Platform } from 'react-native';
import type RNMapView from 'react-native-maps';
import type { MapMarker } from 'react-native-maps';

export const usesMapLibre = Platform.OS === 'android' && Constants.executionEnvironment !== ExecutionEnvironment.StoreClient;

/* eslint-disable @typescript-eslint/no-require-imports */
const impl = (usesMapLibre ? require('./maplibre') : require('react-native-maps')) as typeof import('react-native-maps');
/* eslint-enable @typescript-eslint/no-require-imports */

const MapView = impl.default;
export const Marker = impl.Marker;
export const Polyline = impl.Polyline;
/** Tipo do ref (mesmos métodos nas duas implementações: animateCamera, animateToRegion, fitToCoordinates). */
export type MapViewRef = RNMapView;
export type { MapMarker };
export default MapView;
