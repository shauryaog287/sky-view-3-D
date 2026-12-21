import * as Cesium from 'cesium';
import type { Scene } from 'cesium';
import { backgroundPrograms, type Program } from './backgroundPrograms';

/** The parts of Cesium used here that its type definitions leave out. */
interface TileOptions {
  numberOfDayTextures: number;
  enableFog: boolean;
  surfaceTile: { renderedMesh: { encoding: { quantization: number } }; vectorData?: unknown };
}
interface ShaderSet {
  getShaderProgram(options: TileOptions): Program;
}
const { DerivedCommand, DrawCommand } = Cesium as unknown as {
  DerivedCommand: { createLogDepthCommand(command: object, context: unknown): { command: { shaderProgram: Program } } };
  DrawCommand: new (options: { shaderProgram: Program }) => object;
};

/** Values of Cesium's TerrainQuantization: plain numbers for steep tiles, packed ones for the rest. */
const PLAIN = 0;
const PACKED = 1;

/**
 * Compiles the programs of the ground before they are needed.
 *
 * The ground cannot be left out until its program is ready (see BackgroundPrograms), and it needs a new one for every
 * combination of haze, number of map layers in a tile and way its heights are stored: about fifteen in one visit, each
 * a pause of 0.1 to 0.2 s in the middle of zooming or following a plane. So whenever a combination is used for the
 * first time, the ones a step away from it are compiled in the background, one at a time.
 */
export class GroundPrograms {
  private readonly known = new Set<Program>();
  private readonly guesses: (() => Program)[] = [];
  private current?: Program;

  constructor(private readonly scene: Scene) {
    const set = (scene.globe as unknown as { _surfaceShaderSet: ShaderSet })._surfaceShaderSet;
    const get = set.getShaderProgram;
    set.getShaderProgram = (o) => {
      const p = get.call(set, o);
      if (!this.known.has(p)) {
        this.known.add(p);
        this.guess((g) => get.call(set, g), { ...o });
      }
      return p;
    };
  }

  private guess(get: (o: TileOptions) => Program, o: TileOptions) {
    const { encoding } = o.surfaceTile.renderedMesh;
    const other = Object.create(encoding, { quantization: { value: encoding.quantization === PACKED ? PLAIN : PACKED } });
    // A stand-in, so that the real tile keeps the program it is drawn with.
    const tile = (e: typeof encoding) => ({ renderedMesh: { encoding: e }, vectorData: o.surfaceTile.vectorData });
    this.guesses.push(
      () => get({ ...o, surfaceTile: tile(encoding), enableFog: !o.enableFog }),
      () => get({ ...o, surfaceTile: tile(encoding), numberOfDayTextures: o.numberOfDayTextures + 1 }),
      () => get({ ...o, surfaceTile: tile(other) }),
    );
  }

  /** Once per frame. */
  update() {
    if (this.current) {
      if (!backgroundPrograms(this.scene).ready(this.current)) return;
      this.current = undefined;
    }
    const next = this.guesses.shift();
    if (!next) return;
    const shaderProgram = next();
    const { context, frameState } = this.scene as unknown as { context: unknown; frameState: { useLogDepth: boolean } };
    // What is drawn is a variant of it that writes depth on a logarithmic scale.
    this.current = frameState.useLogDepth
      ? DerivedCommand.createLogDepthCommand(new DrawCommand({ shaderProgram }), context).command.shaderProgram
      : shaderProgram;
  }
}
