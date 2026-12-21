import * as Cesium from 'cesium';
import { Cartesian3, DynamicEnvironmentMapManager, type Model, type Scene } from 'cesium';
import { backgroundPrograms, type Program } from './backgroundPrograms';

/** The parts of Cesium used here that its type definitions leave out. */
interface ComputeCommand {
  shaderProgram?: Program;
  fragmentShaderSource?: object;
  persists: boolean;
  canceled?: boolean;
}
interface FrameState {
  context: object;
  commandList: ComputeCommand[];
  passes: { render: boolean };
}
interface Manager {
  position: Cartesian3;
  shouldRegenerateShaders: boolean;
  _sphericalHarmonicCoefficientsDirty: boolean;
  _irradianceTextureDirty: boolean;
  update(frameState: FrameState): void;
  destroy(): void;
}
interface Context {
  _gl: WebGL2RenderingContext;
  createViewportQuadCommand(fragmentShader: string): { shaderProgram: Program };
}
const C = Cesium as unknown as {
  ShaderProgram: { fromCache(o: object): Program };
  _shadersViewportQuadVS: string;
  _shadersBrdfLutGeneratorFS: string;
};
const Shared = DynamicEnvironmentMapManager as unknown as {
  _activeComputeCommandCount: number;
  isDynamicUpdateSupported(scene: Scene): boolean;
};

/** The sky looks the same from anywhere within this distance, as far as a plane's paint is concerned. */
const SAME_SKY_M = 500_000;
/** Where planes are, roughly: the sky is worked out for this height, wherever the camera is. */
const HEIGHT_M = 5000;

/**
 * The light of the sky on the planes, and its reflection in them, worked out once for all of them.
 *
 * Left alone, Cesium does it for every plane by itself, again after each kilometre flown (every four seconds), and
 * each time stops the page until the graphics card has handed the result back.
 */
export class SkyLight {
  /** Whether there are planes to light. */
  wanted = false;
  private readonly manager: Manager;
  /** Steps waiting for their program (see BackgroundPrograms). */
  private held: ComputeCommand[] = [];
  private fence: WebGLSync | null = null;
  private done: boolean;
  /** Works out a table every shiny surface needs. Cesium compiles it when the first model appears: most of a second. */
  private readonly table: Program;

  constructor(private readonly scene: Scene) {
    this.manager = new DynamicEnvironmentMapManager({ maximumPositionEpsilon: SAME_SKY_M }) as unknown as Manager;
    this.done = !Shared.isDynamicUpdateSupported(scene);
    this.table = this.context.createViewportQuadCommand(C._shadersBrdfLutGeneratorFS).shaderProgram;
    // Its work has to be handed in while Cesium collects what to draw, which is when it updates the scene's primitives.
    scene.primitives.add({
      update: (f: FrameState) => this.update(f),
      isDestroyed: () => false,
      destroy: () => this.manager.destroy(),
    });
  }

  private get context() {
    return (this.scene as unknown as { context: Context }).context;
  }

  /** Planes made before this would be built for a scene without sky light, and compiled again once there is some. */
  get ready() {
    return this.done && !!this.table._program;
  }

  /** Light a new model by the shared sky, the way Cesium shares one between the parts of a 3D tileset. */
  light(model: Model) {
    const m = model as unknown as { _environmentMapManager: Manager };
    m._environmentMapManager.destroy();
    m._environmentMapManager = this.manager;
  }

  private update(f: FrameState) {
    const programs = backgroundPrograms(this.scene);
    if (!f.passes.render || !programs.ready(this.table) || (this.done && !this.wanted && !this.held.length)) return;
    if (this.handingBack()) return;
    const { longitude, latitude } = this.scene.camera.positionCartographic;
    this.manager.position = Cartesian3.fromRadians(longitude, latitude, HEIGHT_M);
    const before = f.commandList.length;
    this.manager.update(f);
    if (this.manager.shouldRegenerateShaders) this.done = true;
    this.held.push(...f.commandList.splice(before));
    this.held = this.held.filter((c) => {
      if (c.canceled) {
        // Cesium counts the steps under way, and expects each to be done.
        Shared._activeComputeCommandCount--;
        return false;
      }
      if (!c.shaderProgram) {
        c.shaderProgram = C.ShaderProgram.fromCache({
          context: f.context,
          vertexShaderSource: C._shadersViewportQuadVS,
          fragmentShaderSource: c.fragmentShaderSource,
          attributeLocations: { position: 0, textureCoordinates: 1 },
        });
        c.persists = true;
      }
      if (!programs.ready(c.shaderProgram)) return true;
      f.commandList.push(c);
      return false;
    });
  }

  /** The last step reads the result back from the graphics card. Asked too early, the page stands still until then. */
  private handingBack(): boolean {
    const m = this.manager;
    if (!m._sphericalHarmonicCoefficientsDirty || m._irradianceTextureDirty) return false;
    const gl = this.context._gl;
    if (!this.fence) {
      this.fence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
      gl.flush();
      return !!this.fence;
    }
    if (!gl.isContextLost() && gl.getSyncParameter(this.fence, gl.SYNC_STATUS) !== gl.SIGNALED) return true;
    gl.deleteSync(this.fence);
    this.fence = null;
    return false;
  }
}
