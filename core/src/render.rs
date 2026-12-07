//! WebGL2 renderer: shadow map pass, glossy 3D pieces, table, particles.

use crate::camera::Camera;
use crate::geom::VERT_FLOATS;
use crate::particles::INST_FLOATS;
use glam::{Mat4, Vec2, Vec3};
use wasm_bindgen::prelude::*;
use std::cell::RefCell;
use std::collections::HashMap;
use web_sys::{
    ImageBitmap, WebGl2RenderingContext as GL, WebGlBuffer, WebGlFramebuffer, WebGlProgram, WebGlTexture,
    WebGlUniformLocation, WebGlVertexArrayObject,
};

/// What the renderer spends per frame; picked per device (see `Game::set_quality`).
#[derive(Clone, Copy, PartialEq)]
pub struct Quality {
    pub shadow_size: i32,
    /// 3x3 soft shadow taps; off = one hardware 2x2 compare.
    pub soft: bool,
    pub aniso: f32,
}

impl Quality {
    pub fn level(q: u8) -> Quality {
        match q {
            0 => Quality { shadow_size: 1024, soft: false, aniso: 1.0 },
            1 => Quality { shadow_size: 1024, soft: true, aniso: 4.0 },
            _ => Quality { shadow_size: 2048, soft: true, aniso: 8.0 },
        }
    }
}

/// Everything a drawn frame depends on besides poses and particles; an equal
/// key (and equal poses) means the picture on screen is already right.
#[derive(Clone, Copy, PartialEq)]
struct FrameKey {
    vp: [f32; 16],
    eye: [f32; 3],
    size: (i32, i32),
    sheen: f32,
    time: f32,
    theme: f32,
    ghost: f32,
}

const PIECE_VS: &str = r#"#version 300 es
precision highp float;
precision highp sampler2D;
layout(location=0) in vec3 aPos;
layout(location=1) in vec3 aNrm;
layout(location=2) in vec2 aUv;
layout(location=3) in vec2 aIm;
uniform mat4 uVP;
uniform mat4 uLightVP;
uniform sampler2D uPose;
out vec3 vW; out vec3 vN; out vec2 vUv; out float vMat; out vec4 vL; out float vGlow; out float vGloss;
vec3 qrot(vec4 q, vec3 v) { return v + 2.0 * cross(q.xyz, cross(q.xyz, v) + q.w * v); }
void main() {
  int i = int(aIm.x + 0.5);
  vec4 a = texelFetch(uPose, ivec2(0, i), 0);
  vec4 q = texelFetch(uPose, ivec2(1, i), 0);
  vec4 e = texelFetch(uPose, ivec2(2, i), 0);
  vec3 w = a.xyz + qrot(q, aPos * a.w);
  vW = w; vN = qrot(q, aNrm); vUv = aUv; vMat = aIm.y; vGlow = e.x; vGloss = e.y;
  vL = uLightVP * vec4(w, 1.0);
  gl_Position = uVP * vec4(w, 1.0);
}"#;

const SHADOW_FN: &str = r#"
uniform highp sampler2DShadow uShadow;
uniform float uTexel;
uniform float uSoft;
float shadowAt(vec4 lp, float bias) {
  vec3 p = lp.xyz / lp.w * 0.5 + 0.5;
  if (p.x < 0.0 || p.x > 1.0 || p.y < 0.0 || p.y > 1.0 || p.z > 1.0) return 1.0;
  // Low quality: a single hardware 2x2 compare.
  if (uSoft < 0.5) return texture(uShadow, vec3(p.xy, p.z - bias));
  float s = 0.0;
  // 3x3 taps, each a hardware 2x2 compare: soft enough, cheap on phones.
  for (int x = -1; x <= 1; x++)
    for (int y = -1; y <= 1; y++)
      s += texture(uShadow, vec3(p.xy + vec2(float(x), float(y)) * uTexel * 1.8, p.z - bias));
  return s / 9.0;
}
"#;

const PIECE_FS: &str = r#"
in vec3 vW; in vec3 vN; in vec2 vUv; in float vMat; in vec4 vL; in float vGlow; in float vGloss;
uniform sampler2D uImg;
uniform vec3 uEye;
uniform vec3 uLight;
uniform float uSheen;
out vec4 o;
// Exact sRGB encode: a plain 1/2.2 power lifts the darks of a dark picture.
vec3 srgb(vec3 c) {
  return mix(c * 12.92, 1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055, step(0.0031308, c));
}
void main() {
  vec3 N = normalize(vN);
  vec3 V = normalize(uEye - vW);
  vec3 L = uLight;
  vec3 H = normalize(L + V);
  bool printed = vMat < 0.5;
  vec3 base = printed ? texture(uImg, vUv).rgb : vec3(0.60, 0.54, 0.45);
  float ndl = max(dot(N, L), 0.0);
  float sh = shadowAt(vL, 0.0012 + 0.0025 * (1.0 - ndl));
  // Neutral light, normalised so a flat unshadowed face shows the picture's
  // own colour (ambient 0.35 + key 0.65); tilted faces and bevels still shade.
  float light = 0.35 * (N.z * 0.5 + 0.5) + 0.65 / L.z * ndl * sh;
  vec3 col = base * light;
  // Gloss only while loose (vGloss eases to 0 after landing), tight and faint,
  // and only where the surface tilts (a lifted, swaying piece or a bevel): a
  // resting face would otherwise wash out wherever it mirrors the light.
  float tilt = smoothstep(0.03, 0.25, length(N.xy));
  float spec = printed ? pow(max(dot(N, H), 0.0), 120.0) * 0.16 * vGloss * tilt : pow(max(dot(N, H), 0.0), 14.0) * 0.04;
  float fres = pow(1.0 - max(dot(N, V), 0.0), 5.0) * (printed ? 0.10 * vGloss : 0.16);
  col += vec3(1.0, 0.98, 0.95) * spec * (0.25 + 0.75 * sh);
  col += vec3(0.6, 0.72, 0.95) * fres;
  col += vec3(1.0, 0.75, 0.32) * vGlow * 0.30;
  if (printed) {
    float diag = (vUv.x + vUv.y) * 0.5;
    // Squared by hand: pow() is undefined for a negative base in GLSL.
    float sd = (diag - uSheen) * 8.0;
    col += vec3(1.0, 0.98, 0.94) * exp(-sd * sd) * 0.55;
  }
  o = vec4(srgb(clamp(col, 0.0, 1.0)), 1.0);
}"#;

const DEPTH_FS: &str = r#"#version 300 es
precision mediump float;
void main() {}"#;

/// The table quad has six vertices, so the per-frame background work (the
/// picture's palette from a tiny mip, the drifting blob centres) is done here
/// and handed to the full-screen fragment shader as flat values.
const TABLE_VS: &str = r#"#version 300 es
precision highp float;
precision highp sampler2D;
layout(location=0) in vec2 aPos;
uniform mat4 uVP;
uniform mat4 uLightVP;
uniform sampler2D uImg;
uniform float uTime;
out vec3 vW; out vec4 vL;
flat out vec3 vPal[4]; flat out vec2 vBlob[4];
// Hue of a palette colour at a set brightness, so dark and bright pictures
// glow about equally.
vec3 tone(vec3 c) {
  vec3 n = c / max(max(c.r, max(c.g, c.b)), 0.02);
  return max(mix(vec3(dot(n, vec3(0.3, 0.59, 0.11))), n, 1.25), 0.0);
}
void main() {
  vec3 w = vec3(aPos, 0.0);
  vW = w; vL = uLightVP * vec4(w, 1.0);
  gl_Position = uVP * vec4(w, 1.0);
  ivec2 sz = textureSize(uImg, 0);
  float lod = max(floor(log2(float(max(sz.x, sz.y)))) - 2.0, 0.0);
  vec2 uv[4] = vec2[4](vec2(0.25, 0.25), vec2(0.75, 0.25), vec2(0.25, 0.75), vec2(0.75, 0.75));
  // Anchors around the play area (centre 0, radius 1), each on two slow,
  // incommensurate sines so the drift never visibly repeats.
  vec2 home[4] = vec2[4](vec2(-0.75, 0.65), vec2(0.8, 0.55), vec2(-0.7, -0.6), vec2(0.75, -0.7));
  for (int k = 0; k < 4; k++) {
    float f = float(k);
    vPal[k] = tone(textureLod(uImg, uv[k], lod).rgb);
    vec2 a = uTime * vec2(0.037 + 0.006 * f, 0.029 + 0.005 * f) + vec2(1.7, 4.1) * f;
    vec2 b = uTime * vec2(0.061 - 0.004 * f, 0.053 + 0.007 * f) + vec2(2.3, 0.9) * f;
    vBlob[k] = home[k] + 0.32 * vec2(sin(a.x), cos(a.y)) + 0.16 * vec2(sin(b.x), cos(b.y));
  }
}"#;

const TABLE_FS: &str = r#"
in vec3 vW; in vec4 vL;
flat in vec3 vPal[4]; flat in vec2 vBlob[4];
uniform sampler2D uImg;
uniform vec2 uBoard;
uniform vec2 uCenter;
uniform float uRadius;
uniform float uGhost;
// 0 = dark table (the default), 1 = light table for the light theme.
uniform float uTheme;
out vec4 o;
void main() {
  vec2 b = vW.xy;
  float d = length(b - uCenter) / uRadius;
  bool light = uTheme > 0.5;
  // Linear colours (encoded at the end). The light felt is a soft grey-lilac,
  // mid enough that pale pieces still stand off it and their shadows read.
  vec3 felt = light
    ? mix(vec3(0.50, 0.48, 0.56), vec3(0.27, 0.26, 0.32), smoothstep(0.15, 1.5, d))
    : mix(vec3(0.030, 0.022, 0.080), vec3(0.0045, 0.0038, 0.012), smoothstep(0.15, 1.5, d));
  float edge = min(min(b.x, uBoard.x - b.x), min(b.y, uBoard.y - b.y));
  float aa = fwidth(edge);
  float inside = smoothstep(-aa, aa, edge);
  vec2 uv = vec2(b.x / uBoard.x, 1.0 - b.y / uBoard.y);
  vec3 g = texture(uImg, clamp(uv, 0.0, 1.0)).rgb;
  float lum = dot(g, vec3(0.3, 0.59, 0.11));
  // The board is a tray sunk into the felt: darker than the felt in both themes.
  vec3 board = light
    ? mix(vec3(0.20, 0.19, 0.25), mix(vec3(lum), g, 0.35) * 0.9, uGhost)
    : mix(vec3(0.010, 0.008, 0.024), mix(vec3(lum), g, 0.35) * 0.55, uGhost);
  board *= mix(light ? 0.72 : 0.55, 1.0, smoothstep(0.0, 0.25, edge));
  // Mood light in the picture's colours, kept off the board and its margin.
  vec2 q = (b - uCenter) / uRadius;
  vec3 glow = vec3(0.0);
  for (int k = 0; k < 4; k++) {
    vec2 e = q - vBlob[k];
    glow += vPal[k] * exp(-dot(e, e) * 2.6);
  }
  float off = smoothstep(0.0, max(2.0, uRadius * 0.2), length(max(max(-b, b - uBoard), 0.0)));
  // Dark: the glow adds light. Light: it tints the felt instead (adding to a
  // light surface would only wash it out).
  felt = light ? felt * mix(vec3(1.0), 0.72 + 0.34 * min(glow, vec3(1.2)), 0.55 * off) : felt + glow * 0.035 * off;
  vec3 col = mix(felt, board, inside);
  float rim = 1.0 - smoothstep(0.0, aa * 2.0 + 0.012, abs(edge));
  col = light ? mix(col, vec3(0.10, 0.08, 0.22), rim * 0.55) : col + vec3(0.42, 0.34, 0.75) * rim * 0.35;
  float sh = shadowAt(vL, 0.0008);
  col *= (light ? 0.36 : 0.30) + (light ? 0.64 : 0.70) * sh;
  // Half-step dither: the soft dark gradients band on 8-bit phone screens.
  float n = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));
  o = vec4(pow(col, vec3(1.0 / 2.2)) + (n - 0.5) / 255.0, 1.0);
}"#;

const PART_VS: &str = r#"#version 300 es
precision highp float;
layout(location=0) in vec2 aCorner;
layout(location=1) in vec4 iPS;
layout(location=2) in vec4 iCol;
layout(location=3) in vec4 iRot;
uniform mat4 uVP;
uniform vec3 uRight;
uniform vec3 uUp;
out vec2 vC; out vec4 vCol; out float vKind;
void main() {
  float kind = iRot.z;
  vec2 c = aCorner;
  vec4 col = iCol;
  if (kind > 1.5 && kind < 2.5) {
    float fl = abs(cos(iRot.y));
    c.x *= fl * 0.9 + 0.1; c.y *= 0.55;
    float s = sin(iRot.x), co = cos(iRot.x);
    c = vec2(co * c.x - s * c.y, s * c.x + co * c.y);
    col.rgb *= 0.55 + 0.45 * fl;
  }
  vec3 w = iPS.xyz + (uRight * c.x + uUp * c.y) * iPS.w;
  vC = aCorner; vCol = col; vKind = kind;
  gl_Position = uVP * vec4(w, 1.0);
}"#;

const PART_FS: &str = r#"#version 300 es
precision mediump float;
in vec2 vC; in vec4 vCol; in float vKind;
uniform float uTheme;
out vec4 o;
void main() {
  float d = length(vC);
  // On the light table the additive glows (sparks, motes) would vanish into the
  // felt, so they are drawn over it instead, and the pale dust turns darker.
  bool light = uTheme > 0.5;
  if (vKind < 0.5) {
    float a = 1.0 - smoothstep(0.0, 1.0, d); a *= a;
    o = light ? vec4(vCol.rgb * a * vCol.a, a * vCol.a * 0.85) : vec4(vCol.rgb * a * vCol.a * 1.8, 0.0);
  } else if (vKind < 1.5) {
    float a = (1.0 - smoothstep(0.2, 1.0, d)) * vCol.a;
    vec3 c = light ? vCol.rgb * 0.32 : vCol.rgb;
    o = vec4(c * a, a);
  } else if (vKind < 2.5) {
    o = vec4(vCol.rgb * vCol.a, vCol.a);
  } else {
    // Ambient mote: an out-of-focus disc, a touch brighter at its rim, added
    // (dark) or laid over the felt as a soft warm fleck (light).
    float a = (1.0 - smoothstep(0.78, 1.0, d)) * (0.7 + 0.3 * smoothstep(0.3, 0.9, d));
    o = light ? vec4(vec3(1.0, 0.97, 0.9) * a * vCol.a * 1.6, a * vCol.a * 1.2) : vec4(vCol.rgb * a * vCol.a, 0.0);
  }
}"#;

pub struct Renderer {
    gl: GL,
    piece: WebGlProgram,
    depth: WebGlProgram,
    table: WebGlProgram,
    part: WebGlProgram,
    piece_vao: WebGlVertexArrayObject,
    piece_vbo: WebGlBuffer,
    piece_ibo: WebGlBuffer,
    index_count: i32,
    table_vao: WebGlVertexArrayObject,
    table_vbo: WebGlBuffer,
    part_vao: WebGlVertexArrayObject,
    part_inst: WebGlBuffer,
    img_tex: WebGlTexture,
    pose_tex: WebGlTexture,
    pose_rows: i32,
    shadow_tex: WebGlTexture,
    shadow_fb: WebGlFramebuffer,
    quality: Quality,
    /// Uniform locations, looked up once per program and name.
    locs: RefCell<HashMap<(u8, &'static str), Option<WebGlUniformLocation>>>,
    /// What the last drawn frame showed; `None` forces the next draw.
    last_key: Option<FrameKey>,
    last_poses: Vec<f32>,
    last_parts: usize,
    /// The shadow map matches `last_poses`.
    shadow_ok: bool,
    /// Frames actually drawn (debug overlay, tests).
    pub drawn: u32,
    light_dir: Vec3,
    pub ghost: f32,
    /// 0 = dark table, 1 = light table.
    pub theme: f32,
    board: Vec2,
}

fn compile(gl: &GL, kind: u32, src: &str) -> Result<web_sys::WebGlShader, JsValue> {
    let s = gl.create_shader(kind).ok_or("create_shader")?;
    gl.shader_source(&s, src);
    gl.compile_shader(&s);
    if !gl.get_shader_parameter(&s, GL::COMPILE_STATUS).as_bool().unwrap_or(false) {
        return Err(JsValue::from_str(&format!("shader: {}", gl.get_shader_info_log(&s).unwrap_or_default())));
    }
    Ok(s)
}

fn program(gl: &GL, vs: &str, fs: &str) -> Result<WebGlProgram, JsValue> {
    let p = gl.create_program().ok_or("create_program")?;
    gl.attach_shader(&p, &compile(gl, GL::VERTEX_SHADER, vs)?);
    gl.attach_shader(&p, &compile(gl, GL::FRAGMENT_SHADER, fs)?);
    gl.link_program(&p);
    if !gl.get_program_parameter(&p, GL::LINK_STATUS).as_bool().unwrap_or(false) {
        return Err(JsValue::from_str(&format!("link: {}", gl.get_program_info_log(&p).unwrap_or_default())));
    }
    Ok(p)
}

/// A depth texture of `size` square with hardware compare, attached to `fb`.
fn shadow_texture(gl: &GL, fb: &WebGlFramebuffer, size: i32) -> Result<WebGlTexture, JsValue> {
    let tex = gl.create_texture().ok_or("tex")?;
    gl.bind_texture(GL::TEXTURE_2D, Some(&tex));
    gl.tex_storage_2d(GL::TEXTURE_2D, 1, GL::DEPTH_COMPONENT24, size, size);
    gl.tex_parameteri(GL::TEXTURE_2D, GL::TEXTURE_MIN_FILTER, GL::LINEAR as i32);
    gl.tex_parameteri(GL::TEXTURE_2D, GL::TEXTURE_MAG_FILTER, GL::LINEAR as i32);
    gl.tex_parameteri(GL::TEXTURE_2D, GL::TEXTURE_WRAP_S, GL::CLAMP_TO_EDGE as i32);
    gl.tex_parameteri(GL::TEXTURE_2D, GL::TEXTURE_WRAP_T, GL::CLAMP_TO_EDGE as i32);
    gl.tex_parameteri(GL::TEXTURE_2D, GL::TEXTURE_COMPARE_MODE, GL::COMPARE_REF_TO_TEXTURE as i32);
    gl.tex_parameteri(GL::TEXTURE_2D, GL::TEXTURE_COMPARE_FUNC, GL::LEQUAL as i32);
    gl.bind_framebuffer(GL::FRAMEBUFFER, Some(fb));
    gl.framebuffer_texture_2d(GL::FRAMEBUFFER, GL::DEPTH_ATTACHMENT, GL::TEXTURE_2D, Some(&tex), 0);
    gl.bind_framebuffer(GL::FRAMEBUFFER, None);
    Ok(tex)
}

fn frag(body: &str) -> String {
    format!("#version 300 es\nprecision highp float;\nprecision highp sampler2D;\n{SHADOW_FN}\n{body}")
}

impl Renderer {
    pub fn new(gl: GL, quality: u8) -> Result<Renderer, JsValue> {
        let piece = program(&gl, PIECE_VS, &frag(PIECE_FS))?;
        let depth = program(&gl, PIECE_VS, DEPTH_FS)?;
        let table = program(&gl, TABLE_VS, &frag(TABLE_FS))?;
        let part = program(&gl, PART_VS, PART_FS)?;

        // Piece mesh VAO (buffers filled by set_mesh).
        let piece_vao = gl.create_vertex_array().ok_or("vao")?;
        let piece_vbo = gl.create_buffer().ok_or("vbo")?;
        let piece_ibo = gl.create_buffer().ok_or("ibo")?;
        gl.bind_vertex_array(Some(&piece_vao));
        gl.bind_buffer(GL::ARRAY_BUFFER, Some(&piece_vbo));
        gl.bind_buffer(GL::ELEMENT_ARRAY_BUFFER, Some(&piece_ibo));
        let stride = (VERT_FLOATS * 4) as i32;
        for (loc, size, off) in [(0u32, 3, 0), (1, 3, 12), (2, 2, 24), (3, 2, 32)] {
            gl.enable_vertex_attrib_array(loc);
            gl.vertex_attrib_pointer_with_i32(loc, size, GL::FLOAT, false, stride, off);
        }

        // Table quad VAO.
        let table_vao = gl.create_vertex_array().ok_or("vao")?;
        let table_vbo = gl.create_buffer().ok_or("vbo")?;
        gl.bind_vertex_array(Some(&table_vao));
        gl.bind_buffer(GL::ARRAY_BUFFER, Some(&table_vbo));
        gl.enable_vertex_attrib_array(0);
        gl.vertex_attrib_pointer_with_i32(0, 2, GL::FLOAT, false, 8, 0);

        // Particle VAO: static corner quad + per-instance data.
        let part_vao = gl.create_vertex_array().ok_or("vao")?;
        gl.bind_vertex_array(Some(&part_vao));
        let corners = gl.create_buffer().ok_or("vbo")?;
        gl.bind_buffer(GL::ARRAY_BUFFER, Some(&corners));
        let quad: [f32; 12] = [-1., -1., 1., -1., -1., 1., -1., 1., 1., -1., 1., 1.];
        unsafe {
            gl.buffer_data_with_array_buffer_view(GL::ARRAY_BUFFER, &js_sys::Float32Array::view(&quad), GL::STATIC_DRAW);
        }
        gl.enable_vertex_attrib_array(0);
        gl.vertex_attrib_pointer_with_i32(0, 2, GL::FLOAT, false, 8, 0);
        let part_inst = gl.create_buffer().ok_or("vbo")?;
        gl.bind_buffer(GL::ARRAY_BUFFER, Some(&part_inst));
        let pstride = (INST_FLOATS * 4) as i32;
        for (loc, off) in [(1u32, 0), (2, 16), (3, 32)] {
            gl.enable_vertex_attrib_array(loc);
            gl.vertex_attrib_pointer_with_i32(loc, 4, GL::FLOAT, false, pstride, off);
            gl.vertex_attrib_divisor(loc, 1);
        }
        gl.bind_vertex_array(None);

        let img_tex = gl.create_texture().ok_or("tex")?;
        let pose_tex = gl.create_texture().ok_or("tex")?;
        gl.bind_texture(GL::TEXTURE_2D, Some(&pose_tex));
        gl.tex_parameteri(GL::TEXTURE_2D, GL::TEXTURE_MIN_FILTER, GL::NEAREST as i32);
        gl.tex_parameteri(GL::TEXTURE_2D, GL::TEXTURE_MAG_FILTER, GL::NEAREST as i32);

        let quality = Quality::level(quality);
        let shadow_fb = gl.create_framebuffer().ok_or("fb")?;
        let shadow_tex = shadow_texture(&gl, &shadow_fb, quality.shadow_size)?;

        Ok(Renderer {
            gl,
            piece,
            depth,
            table,
            part,
            piece_vao,
            piece_vbo,
            piece_ibo,
            index_count: 0,
            table_vao,
            table_vbo,
            part_vao,
            part_inst,
            img_tex,
            pose_tex,
            pose_rows: 0,
            shadow_tex,
            shadow_fb,
            quality,
            locs: RefCell::new(HashMap::new()),
            last_key: None,
            last_poses: Vec::new(),
            last_parts: 0,
            shadow_ok: false,
            drawn: 0,
            light_dir: Vec3::new(-0.42, 0.5, 1.0).normalize(),
            ghost: 0.22,
            theme: 0.0,
            board: Vec2::ONE,
        })
    }

    /// Switches quality level at run time (MSAA is fixed with the context).
    pub fn set_quality(&mut self, q: u8) {
        let q = Quality::level(q);
        if q == self.quality {
            return;
        }
        if q.shadow_size != self.quality.shadow_size {
            if let Ok(tex) = shadow_texture(&self.gl, &self.shadow_fb, q.shadow_size) {
                self.gl.delete_texture(Some(&self.shadow_tex));
                self.shadow_tex = tex;
            } else {
                return;
            }
        }
        self.quality = q;
        self.gl.bind_texture(GL::TEXTURE_2D, Some(&self.img_tex));
        self.apply_aniso();
        self.invalidate();
    }

    fn apply_aniso(&self) {
        let gl = &self.gl;
        if gl.get_extension("EXT_texture_filter_anisotropic").ok().flatten().is_some() {
            gl.tex_parameterf(GL::TEXTURE_2D, 0x84FE, self.quality.aniso);
        }
    }

    /// The next `render` draws even if nothing seems to have changed (the
    /// canvas was resized or its buffer is about to be read back).
    pub fn invalidate(&mut self) {
        self.last_key = None;
        self.shadow_ok = false;
    }

    pub fn max_texture_size(&self) -> i32 {
        self.gl.get_parameter(GL::MAX_TEXTURE_SIZE).ok().and_then(|v| v.as_f64()).unwrap_or(2048.0) as i32
    }

    pub fn set_image(&mut self, img: &ImageBitmap) -> Result<(), JsValue> {
        let gl = &self.gl;
        gl.bind_texture(GL::TEXTURE_2D, Some(&self.img_tex));
        gl.pixel_storei(GL::UNPACK_FLIP_Y_WEBGL, 0);
        gl.tex_image_2d_with_u32_and_u32_and_image_bitmap(
            GL::TEXTURE_2D,
            0,
            GL::SRGB8_ALPHA8 as i32,
            GL::RGBA,
            GL::UNSIGNED_BYTE,
            img,
        )?;
        gl.generate_mipmap(GL::TEXTURE_2D);
        gl.tex_parameteri(GL::TEXTURE_2D, GL::TEXTURE_MIN_FILTER, GL::LINEAR_MIPMAP_LINEAR as i32);
        gl.tex_parameteri(GL::TEXTURE_2D, GL::TEXTURE_MAG_FILTER, GL::LINEAR as i32);
        gl.tex_parameteri(GL::TEXTURE_2D, GL::TEXTURE_WRAP_S, GL::CLAMP_TO_EDGE as i32);
        gl.tex_parameteri(GL::TEXTURE_2D, GL::TEXTURE_WRAP_T, GL::CLAMP_TO_EDGE as i32);
        self.apply_aniso();
        self.invalidate();
        Ok(())
    }

    pub fn set_mesh(&mut self, verts: &[f32], idx: &[u32], pieces: usize, board: Vec2, bmin: Vec2, bmax: Vec2) {
        let gl = &self.gl;
        gl.bind_vertex_array(Some(&self.piece_vao));
        gl.bind_buffer(GL::ARRAY_BUFFER, Some(&self.piece_vbo));
        unsafe {
            gl.buffer_data_with_array_buffer_view(GL::ARRAY_BUFFER, &js_sys::Float32Array::view(verts), GL::STATIC_DRAW);
        }
        gl.bind_buffer(GL::ELEMENT_ARRAY_BUFFER, Some(&self.piece_ibo));
        unsafe {
            gl.buffer_data_with_array_buffer_view(GL::ELEMENT_ARRAY_BUFFER, &js_sys::Uint32Array::view(idx), GL::STATIC_DRAW);
        }
        gl.bind_vertex_array(None);
        self.index_count = idx.len() as i32;

        gl.bind_texture(GL::TEXTURE_2D, Some(&self.pose_tex));
        let _ = gl.tex_image_2d_with_i32_and_i32_and_i32_and_format_and_type_and_opt_array_buffer_view(
            GL::TEXTURE_2D, 0, GL::RGBA32F as i32, 3, pieces as i32, 0, GL::RGBA, GL::FLOAT, None,
        );
        self.pose_rows = pieces as i32;
        self.board = board;
        self.last_key = None;
        self.shadow_ok = false;
        self.last_poses.clear();

        // Table: a generous quad around the play area.
        let pad = (bmax - bmin).max_element() * 2.0 + 10.0;
        let (a, b) = (bmin - Vec2::splat(pad), bmax + Vec2::splat(pad));
        let q: [f32; 12] = [a.x, a.y, b.x, a.y, a.x, b.y, a.x, b.y, b.x, a.y, b.x, b.y];
        gl.bind_buffer(GL::ARRAY_BUFFER, Some(&self.table_vbo));
        unsafe {
            gl.buffer_data_with_array_buffer_view(GL::ARRAY_BUFFER, &js_sys::Float32Array::view(&q), GL::STATIC_DRAW);
        }
    }

    fn light_vp(&self, bmin: Vec2, bmax: Vec2) -> Mat4 {
        let c = ((bmin + bmax) * 0.5).extend(0.0);
        let r = (bmax - bmin).length() * 0.5 + 1.0;
        let eye = c + self.light_dir * (r * 2.0 + 4.0);
        let view = crate::camera::look_at(eye, c, Vec3::Y);
        let proj = crate::camera::orthographic(-r, r, -r, r, 0.1, r * 4.0 + 8.0);
        proj * view
    }

    /// Behind the table (before a puzzle loads): the felt's edge tone, sRGB.
    fn clear_rgb(&self) -> (f32, f32, f32) {
        if self.theme > 0.5 { (0.56, 0.55, 0.60) } else { (0.055, 0.047, 0.114) }
    }

    fn u(&self, p: &WebGlProgram, name: &'static str) -> Option<WebGlUniformLocation> {
        let id = if std::ptr::eq(p, &self.piece) {
            0
        } else if std::ptr::eq(p, &self.depth) {
            1
        } else if std::ptr::eq(p, &self.table) {
            2
        } else {
            3
        };
        self.locs.borrow_mut().entry((id, name)).or_insert_with(|| self.gl.get_uniform_location(p, name)).clone()
    }

    /// `time` drives the background drift (held fixed when motion is off).
    pub fn render(&mut self, cam: &Camera, poses: &[f32], parts: &[f32], sheen: f32, time: f32) {
        // A still scene is already on screen: skip the whole frame. With
        // only the camera moving, the shadow map is still good.
        let key = FrameKey {
            vp: cam.vp.to_cols_array(),
            eye: cam.eye.to_array(),
            size: (cam.vw as i32, cam.vh as i32),
            sheen,
            time,
            theme: self.theme,
            ghost: self.ghost,
        };
        let same_poses = self.last_poses == poses;
        if same_poses && parts.is_empty() && self.last_parts == 0 && self.last_key == Some(key) {
            return;
        }
        let shadow_ok = self.shadow_ok && same_poses;
        if !same_poses {
            self.last_poses.clear();
            self.last_poses.extend_from_slice(poses);
        }
        self.last_key = Some(key);
        self.last_parts = parts.len();
        self.shadow_ok = self.index_count != 0;
        self.drawn = self.drawn.wrapping_add(1);
        let size = self.quality.shadow_size;
        let soft = if self.quality.soft { 1.0 } else { 0.0 };
        let gl = &self.gl;
        if self.index_count == 0 {
            let (cr, cg, cb) = self.clear_rgb();
            gl.clear_color(cr, cg, cb, 1.0);
            gl.clear(GL::COLOR_BUFFER_BIT);
            return;
        }
        gl.active_texture(GL::TEXTURE2);
        gl.bind_texture(GL::TEXTURE_2D, Some(&self.pose_tex));
        unsafe {
            let _ = gl.tex_sub_image_2d_with_i32_and_i32_and_u32_and_type_and_opt_array_buffer_view(
                GL::TEXTURE_2D, 0, 0, 0, 3, self.pose_rows, GL::RGBA, GL::FLOAT,
                Some(&js_sys::Float32Array::view(poses)),
            );
        }
        let lvp = self.light_vp(cam.bmin, cam.bmax);
        gl.enable(GL::DEPTH_TEST);
        gl.depth_func(GL::LEQUAL);
        gl.disable(GL::CULL_FACE);

        // 1. Shadow map (kept from the last frame while no piece has moved).
        if !shadow_ok {
            gl.bind_framebuffer(GL::FRAMEBUFFER, Some(&self.shadow_fb));
            gl.viewport(0, 0, size, size);
            gl.depth_mask(true);
            gl.clear(GL::DEPTH_BUFFER_BIT);
            gl.enable(GL::POLYGON_OFFSET_FILL);
            gl.polygon_offset(2.0, 4.0);
            gl.use_program(Some(&self.depth));
            gl.active_texture(GL::TEXTURE2);
            gl.bind_texture(GL::TEXTURE_2D, Some(&self.pose_tex));
            gl.uniform1i(self.u(&self.depth, "uPose").as_ref(), 2);
            gl.uniform_matrix4fv_with_f32_array(self.u(&self.depth, "uVP").as_ref(), false, &lvp.to_cols_array());
            gl.uniform_matrix4fv_with_f32_array(self.u(&self.depth, "uLightVP").as_ref(), false, &lvp.to_cols_array());
            gl.bind_vertex_array(Some(&self.piece_vao));
            gl.draw_elements_with_i32(GL::TRIANGLES, self.index_count, GL::UNSIGNED_INT, 0);
            gl.disable(GL::POLYGON_OFFSET_FILL);
        }

        // 2. Main pass.
        gl.bind_framebuffer(GL::FRAMEBUFFER, None);
        gl.viewport(0, 0, cam.vw as i32, cam.vh as i32);
        let (cr, cg, cb) = self.clear_rgb();
        gl.clear_color(cr, cg, cb, 1.0);
        gl.clear(GL::COLOR_BUFFER_BIT | GL::DEPTH_BUFFER_BIT);
        gl.active_texture(GL::TEXTURE0);
        gl.bind_texture(GL::TEXTURE_2D, Some(&self.img_tex));
        gl.active_texture(GL::TEXTURE1);
        gl.bind_texture(GL::TEXTURE_2D, Some(&self.shadow_tex));
        let texel = 1.0 / size as f32;
        let vp = cam.vp.to_cols_array();
        let lvpa = lvp.to_cols_array();

        // Table.
        let t = &self.table;
        gl.use_program(Some(t));
        gl.uniform_matrix4fv_with_f32_array(self.u(t, "uVP").as_ref(), false, &vp);
        gl.uniform_matrix4fv_with_f32_array(self.u(t, "uLightVP").as_ref(), false, &lvpa);
        gl.uniform1i(self.u(t, "uImg").as_ref(), 0);
        gl.uniform1i(self.u(t, "uShadow").as_ref(), 1);
        gl.uniform1f(self.u(t, "uTexel").as_ref(), texel);
        gl.uniform1f(self.u(t, "uSoft").as_ref(), soft);
        gl.uniform2f(self.u(t, "uBoard").as_ref(), self.board.x, self.board.y);
        let c = (cam.bmin + cam.bmax) * 0.5;
        gl.uniform2f(self.u(t, "uCenter").as_ref(), c.x, c.y);
        gl.uniform1f(self.u(t, "uRadius").as_ref(), (cam.bmax - cam.bmin).length() * 0.5);
        gl.uniform1f(self.u(t, "uGhost").as_ref(), self.ghost);
        gl.uniform1f(self.u(t, "uTheme").as_ref(), self.theme);
        gl.uniform1f(self.u(t, "uTime").as_ref(), time);
        gl.bind_vertex_array(Some(&self.table_vao));
        gl.draw_arrays(GL::TRIANGLES, 0, 6);

        // Pieces.
        let p = &self.piece;
        gl.use_program(Some(p));
        gl.uniform_matrix4fv_with_f32_array(self.u(p, "uVP").as_ref(), false, &vp);
        gl.uniform_matrix4fv_with_f32_array(self.u(p, "uLightVP").as_ref(), false, &lvpa);
        gl.uniform1i(self.u(p, "uImg").as_ref(), 0);
        gl.uniform1i(self.u(p, "uShadow").as_ref(), 1);
        gl.uniform1i(self.u(p, "uPose").as_ref(), 2);
        gl.uniform1f(self.u(p, "uTexel").as_ref(), texel);
        gl.uniform1f(self.u(p, "uSoft").as_ref(), soft);
        gl.uniform3f(self.u(p, "uEye").as_ref(), cam.eye.x, cam.eye.y, cam.eye.z);
        gl.uniform3f(self.u(p, "uLight").as_ref(), self.light_dir.x, self.light_dir.y, self.light_dir.z);
        gl.uniform1f(self.u(p, "uSheen").as_ref(), sheen);
        gl.bind_vertex_array(Some(&self.piece_vao));
        gl.draw_elements_with_i32(GL::TRIANGLES, self.index_count, GL::UNSIGNED_INT, 0);

        // Particles.
        let n = parts.len() / INST_FLOATS;
        if n > 0 {
            let pp = &self.part;
            gl.use_program(Some(pp));
            gl.uniform_matrix4fv_with_f32_array(self.u(pp, "uVP").as_ref(), false, &vp);
            gl.uniform1f(self.u(pp, "uTheme").as_ref(), self.theme);
            let right = cam.view.row(0).truncate();
            let up = cam.view.row(1).truncate();
            gl.uniform3f(self.u(pp, "uRight").as_ref(), right.x, right.y, right.z);
            gl.uniform3f(self.u(pp, "uUp").as_ref(), up.x, up.y, up.z);
            gl.bind_vertex_array(Some(&self.part_vao));
            gl.bind_buffer(GL::ARRAY_BUFFER, Some(&self.part_inst));
            unsafe {
                gl.buffer_data_with_array_buffer_view(GL::ARRAY_BUFFER, &js_sys::Float32Array::view(parts), GL::DYNAMIC_DRAW);
            }
            gl.enable(GL::BLEND);
            gl.blend_func(GL::ONE, GL::ONE_MINUS_SRC_ALPHA);
            gl.depth_mask(false);
            gl.draw_arrays_instanced(GL::TRIANGLES, 0, 6, n as i32);
            gl.depth_mask(true);
            gl.disable(GL::BLEND);
        }
        gl.bind_vertex_array(None);
    }
}
