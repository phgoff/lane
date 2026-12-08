import { computed, Image, View } from "nsh";
import {
  hasSnapshotTilesReady,
  isFrameInPaddedViewport,
  SNAPSHOT_TILE_MIN_HEIGHT,
  snapshotKeyFromUrl,
  snapshotTilesForBaseUrl,
  type SnapshotTile,
  type ViewportCamera,
} from "../store/snapshots";

// Mount 2x Retina vertical PNG tiles (-r*.png) at 24% zoom so non-Metal fallback
// and actively dragged frames stay crisp without waiting until 55%.
const TILE_MOUNT_ZOOM = 0.24;
const TILE_UNMOUNT_ZOOM = 0.20;

export interface CanvasFrameTilesProps {
  slug: string;
  testIDPrefix: string;
  baseUrl: () => string | null;
  active?: () => boolean;
  suppressTiles?: () => boolean;
  frameX: () => number;
  frameY: () => number;
  width: () => number;
  height: () => number;
  camera: () => ViewportCamera;
  zIndex?: number;
  onBaseLoad?: (url: string) => void;
}

export function CanvasFrameTiles(props: CanvasFrameTilesProps) {
  const allTiles = computed<SnapshotTile[]>(() => {
    if (props.active && !props.active()) return [];
    const url = props.baseUrl();
    const h = props.height();
    if (!url || h <= SNAPSHOT_TILE_MIN_HEIGHT) return [];
    const key = snapshotKeyFromUrl(url);
    if (!key || !hasSnapshotTilesReady(props.slug, key)) return [];
    return snapshotTilesForBaseUrl(url, h);
  });

  const tilesEnabled = computed<boolean>((previous) => {
    if (props.suppressTiles?.() || allTiles().length === 0) return false;
    const z = props.camera().zoom;
    return previous ? z >= TILE_UNMOUNT_ZOOM : z >= TILE_MOUNT_ZOOM;
  });

  const visibleTiles = computed<SnapshotTile[]>((previous) => {
    if (!tilesEnabled()) {
      return previous && previous.length === 0 ? previous : [];
    }
    const tiles = allTiles();
    if (tiles.length === 0) return previous && previous.length === 0 ? previous : [];
    const cam = props.camera();
    const fx = props.frameX();
    const fy = props.frameY();
    const fw = props.width();
    const pad = 0.08;
    const next = tiles.filter((tile) =>
      isFrameInPaddedViewport(
        { x: fx, y: fy + tile.y, width: fw, height: tile.height },
        cam,
        pad,
      ),
    );
    if (
      previous &&
      previous.length === next.length &&
      previous.every((item, idx) => item.url === next[idx]?.url)
    ) {
      return previous;
    }
    return next;
  });

  return (
    <If when={props.baseUrl()}>
      {(url) => (
        <View
          class="absolute top-0 left-0 pointer-events-none"
          style={{
            width: props.width(),
            height: props.height(),
            zIndex: props.zIndex ?? 4,
          }}
        >
          <Image
            testID={props.testIDPrefix}
            src={url()}
            onLoad={() => props.onBaseLoad?.(url())}
            class="absolute top-0 left-0 object-cover object-top-left pointer-events-none"
            style={{
              width: props.width(),
              height: props.height(),
              zIndex: 1,
            }}
          />
          <Each of={visibleTiles()} key={(t) => t.url}>
            {(tile) => (
              <Image
                testID={`${props.testIDPrefix}-tile-${tile().index}`}
                src={tile().url}
                class="absolute left-0 object-cover object-top-left pointer-events-none"
                style={{
                  top: tile().y,
                  width: props.width(),
                  height: tile().height,
                  zIndex: 2,
                }}
              />
            )}
          </Each>
        </View>
      )}
    </If>
  );
}
