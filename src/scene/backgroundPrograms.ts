import { BillboardCollection, Model, Primitive, type Scene } from 'cesium';

/** The parts of Cesium's renderer used here: present at run time, missing from its type definitions. */
export interface Program {
  _program?: WebGLProgram;
  _vertexShaderText: string;
  _fragmentShaderText: string;
  _attributeLocations?: Record<string, number>;
  readonly allUniforms: unknown;
  _cachedShader?: { count: number };
  _vertexAttributes?: object;
}
interface Command {
  owner?: object;
  pass?: number;
  _shaderProgram: Program;
}
interface Context {
  _gl: WebGL2RenderingContext;
  draw(command: Command, passState?: unknown, program?: Program, uniforms?: unknown): void;
  shaderCache: { getShaderProgram(options: object): Program };
}
interface Internals {
  context: Context;
  frameState: { frameNumber: number; passes: { pick: boolean } };
}

/**
 * Compiles graphics programs in the background instead of stopping the page.
 *
 * Every kind of thing on screen needs its own little program on the graphics card, compiled the first time it is
 * drawn. Cesium asks for the result at once, so the browser stands still until it is done: a quarter of a second for
 * one plane, one and a half for the clouds, several seconds in a row when a plane is first followed. Browsers can
 * compile in parallel and say when a program is done (KHR_parallel_shader_compile), so here the things that can appear
 * a moment later (planes, airport buildings, lights, symbols, clouds) are simply not drawn until theirs is ready. The
 * rest (sky, lines, and the ground, see GroundPrograms) still waits, and so does everything where the browser cannot
 * compile in parallel.
 *
 * Programs are also kept once compiled: Cesium throws one away as soon as nothing on screen uses it, and would compile
 * it afresh each time clouds or haze come back.
 */
export class BackgroundPrograms {
  private readonly gl: WebGL2RenderingContext;
  private readonly done?: number;
  private readonly jobs = new Map<Program, { program: WebGLProgram; asked: number }>();
  /** Things not drawn because a program of theirs is not ready, with the last frame that happened in. */
  private readonly late = new Map<object, number>();
  private readonly patient = new Set<object>();
  /**
   * Symbols and labels already on screen, with the program last used in each pass. They come in hundreds and must not
   * all blink when one of them starts to need more: until the new program is ready, they are drawn with that one.
   */
  private readonly symbols = new WeakMap<object, Map<number | undefined, Program>>();
  private readonly scene: Internals;

  constructor(scene: Scene) {
    this.scene = scene as unknown as Internals;
    const { context } = this.scene;
    this.gl = context._gl;
    this.done = this.gl.getExtension('KHR_parallel_shader_compile')?.COMPLETION_STATUS_KHR;

    const { shaderCache } = context;
    const get = shaderCache.getShaderProgram;
    shaderCache.getShaderProgram = function (options) {
      const p = get.call(this, options);
      // One user more than there really are, so the program is never thrown away.
      if (p._cachedShader?.count === 1) {
        p._cachedShader.count = 2;
        // Primitives ask for these as soon as they are made, for a check whose outcome is known, and Cesium would
        // compile the program to answer.
        Object.defineProperty(p, 'vertexAttributes', { get: () => p._vertexAttributes ?? {} });
      }
      return p;
    };

    if (this.done === undefined) return;
    const draw = context.draw;
    context.draw = (command, passState, program, uniforms) => {
      const { owner } = command;
      if (owner && this.canWait(owner) && !this.scene.frameState.passes.pick) {
        const frame = this.scene.frameState.frameNumber;
        if (!this.ready(program ?? command._shaderProgram)) this.late.set(owner, frame);
        // All of it or nothing: no planes without wings.
        if (this.waiting(owner)) return;
        if (owner instanceof BillboardCollection) this.symbols.set(owner, new Map());
      }
      const used = owner && this.symbols.get(owner);
      if (used && !this.scene.frameState.passes.pick) {
        const wanted = program ?? command._shaderProgram;
        const last = used.get(command.pass);
        if (last && last !== wanted && !this.ready(wanted)) program = last;
        else used.set(command.pass, wanted);
      }
      draw.call(context, command, passState, program, uniforms);
    };
  }

  private canWait(owner: object) {
    return owner instanceof Model || owner instanceof Primitive || (owner instanceof BillboardCollection && !this.symbols.has(owner)) || this.patient.has(owner);
  }

  /** Something else that may appear a moment later. */
  mayWait(owner: object) {
    this.patient.add(owner);
  }

  /** Whether this is left out of the picture because a program of it is still compiling. */
  waiting(owner: object): boolean {
    const last = this.late.get(owner);
    if (last === undefined) return false;
    if (last >= this.scene.frameState.frameNumber - 1) return true;
    this.late.delete(owner);
    return false;
  }

  /** Whether a program can be used without waiting. Starts compiling it the first time it is asked about. */
  ready(p: Program): boolean {
    if (p._program || this.done === undefined) return true;
    const { gl } = this;
    const frame = this.scene.frameState.frameNumber;
    const job = this.jobs.get(p);
    if (!job) {
      this.jobs.set(p, { program: this.compile(p), asked: frame });
      return false;
    }
    if (job.asked === frame) return false;
    job.asked = frame;
    if (!gl.isContextLost() && !gl.getProgramParameter(job.program, this.done)) return false;
    this.jobs.delete(p);
    // A program that does not compile goes the usual way: Cesium tries it again and reports what is wrong with it.
    if (gl.getProgramParameter(job.program, gl.LINK_STATUS)) this.adopt(p, job.program);
    else gl.deleteProgram(job.program);
    return true;
  }

  /** The same steps as Cesium's createAndLinkProgram, without asking for the result. */
  private compile(p: Program): WebGLProgram {
    const { gl } = this;
    const program = gl.createProgram();
    for (const [type, text] of [
      [gl.VERTEX_SHADER, p._vertexShaderText],
      [gl.FRAGMENT_SHADER, p._fragmentShaderText],
    ] as const) {
      const shader = gl.createShader(type)!;
      gl.shaderSource(shader, text);
      gl.compileShader(shader);
      gl.attachShader(program, shader);
      // Only marks it: it goes when the program does.
      gl.deleteShader(shader);
    }
    for (const [name, at] of Object.entries(p._attributeLocations ?? {})) gl.bindAttribLocation(program, at, name);
    gl.linkProgram(program);
    return program;
  }

  /**
   * Hand Cesium the finished program. It has no way in for one, so while it sets the program up (looks up the
   * uniforms and so on), the calls it would compile with do nothing and "create" returns ours.
   */
  private adopt(p: Program, program: WebGLProgram) {
    const gl = this.gl as unknown as Record<string, unknown>;
    const calls = ['createShader', 'shaderSource', 'compileShader', 'attachShader', 'bindAttribLocation', 'linkProgram', 'deleteShader', 'createProgram'];
    for (const c of calls) gl[c] = () => (c === 'createProgram' ? program : null);
    try {
      void p.allUniforms;
    } finally {
      for (const c of calls) delete gl[c];
    }
  }
}

const perScene = new WeakMap<Scene, BackgroundPrograms>();

export function backgroundPrograms(scene: Scene): BackgroundPrograms {
  let b = perScene.get(scene);
  if (!b) perScene.set(scene, (b = new BackgroundPrograms(scene)));
  return b;
}
