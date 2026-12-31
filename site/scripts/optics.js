// Environment-mapped optical glass and moving brass rings.
const vertex = `#version 300 es
out vec2 screen;
void main() {
  vec2 xy = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
  screen = xy * 2.0 - 1.0;
  gl_Position = vec4(screen, 0.0, 1.0);
}`;

const common = `#version 300 es
precision highp float;
in vec2 screen;
out vec4 color;
uniform sampler2D map;
const float PI = 3.14159265;

vec2 uvFor(vec3 ray) {
  return vec2(.5 + atan(ray.x,ray.z)/(2.*PI), .5 - asin(clamp(ray.y,-1.,1.))/PI);
}
mat2 spin(float angle) {
  float c = cos(angle), s = sin(angle);
  return mat2(c,s,-s,c);
}
float grain(vec2 uv) {
  vec3 p = fract(uv.xyx * .1031);
  p += dot(p, p.yzx + 33.33);
  return fract((p.x + p.y) * p.z);
}
`;

const mirror = common + `
uniform float time;
uniform vec2 pointer;
uniform float hover;

// Intersect the viewing ray with a tilted brass band and depth-sort the
// resulting arc against the mirror and the other bands.
void band(vec2 p, vec3 axis, float radius, float thickness, inout float front) {
  vec3 n = normalize(axis);
  float z = -dot(n.xy,p)/n.z;
  vec3 q = vec3(p,z);
  vec3 normal = normalize(q);
  float d = length(q)-radius;
  float w = max(fwidth(d), .003);
  float edge = 1.-smoothstep(thickness,thickness+w,abs(d));
  if (edge <= 0. || z < front) return;
  front = z;
  float light = .52 + dot(normal,vec3(-.37,.36,.2));
  float rim = smoothstep(.4,.8,abs(d)/thickness);
  vec3 brass = mix(vec3(.52,.21,.09),vec3(1.,.82,.53),light);
  brass += .21 * smoothstep(.05,.38,d/thickness);
  brass = mix(brass, vec3(.16,.077,.04), rim);
  brass += (grain(gl_FragCoord.xy)-.5)*.12;
  color = mix(color,vec4(brass,1.),edge);
}

void main() {
  vec2 p = screen * 1.94;
  float t = time*.55;
  float r = dot(p,p);
  float front = -3.;
  color = vec4(0.);
  if (r < 1.) {
    float z = sqrt(1.-r);
    front = z;
    vec3 normal = vec3(p,z);
    vec3 ray = reflect(vec3(0.,0.,-1.), normal);
    ray.yz = spin(.31 + .08*sin(t) - pointer.y*.24) * ray.yz;
    ray.xz = spin(2.*t + pointer.x*.65) * ray.xz;
    vec2 uv = uvFor(ray);
    vec3 scene = texture(map,uv).rgb;
    vec3 metal = mix(scene * vec3(.63,.65,.74), vec3(.22,.23,.29),.14);
    metal *= .62 + .65*smoothstep(-.35,.52,p.y);
    float fresnel = pow(1.-z,2.7);
    metal = mix(metal,vec3(1.,.97,.91),.94*fresnel);
    float highlight = max(dot(normal, normalize(vec3(-.52,.75,.65))),0.);
    metal += vec3(1.,.96,.9) * (pow(highlight,12.)*.35 + pow(highlight,86.)*1.3);
    metal += .30*smoothstep(.45,1.,p.y) + .28*smoothstep(.88,.95,r);
    metal += .48*pow(max(dot(normal,normalize(vec3(.44,-.82,.55))),0.),56.);
    metal *= 1. + .24*hover;
    color = vec4(metal,1.-smoothstep(.975,1.,r));
  }
  float a = t + pointer.x*.38;
  band(p,vec3(.36*cos(a),.8,.38 + .22*sin(a)),1.42+.04*hover,.059,front);
  band(p,vec3(.65*sin(a*1.3),.4*cos(a*.8),.65),1.21+.06*hover,.051,front);
  band(p,vec3(-.88+.18*sin(a),.38*cos(a),.36+.11*cos(a)),1.095,.035,front);
}`;

function pipeline(canvas, fragment) {
  const gl = canvas.getContext('webgl2', {depth:false, antialias:false, premultipliedAlpha:false});
  if (!gl) return null;
  const program = gl.createProgram();
  for (const [kind, code] of [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, fragment]]) {
    const shader = gl.createShader(kind);
    gl.shaderSource(shader,code);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(shader));
    gl.attachShader(program,shader);
    gl.deleteShader(shader);
  }
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program,gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(program));
  gl.useProgram(program);
  const uniforms = {};
  const textures = [];
  for (let i=0; i<gl.getProgramParameter(program, gl.ACTIVE_UNIFORMS); i++) {
    const {name} = gl.getActiveUniform(program,i);
    uniforms[name] = gl.getUniformLocation(program,name);
  }
  function texture(name, image, index=0) {
    gl.activeTexture(gl.TEXTURE0 + index);
    textures[index] ??= gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D,textures[index]);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL,false);
    gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA,gl.RGBA,gl.UNSIGNED_BYTE,image);
    gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_T,gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,gl.LINEAR);
    gl.uniform1i(uniforms[name],index);
  }
  function draw() {
    gl.viewport(0,0,canvas.width,canvas.height);
    gl.drawArrays(gl.TRIANGLES,0,3);
  }
  return {gl,uniforms,texture,draw};
}

export function createMirror(canvas, sky) {
  const pipe = pipeline(canvas, mirror);
  if (!pipe) return null;
  const {gl,uniforms,texture,draw} = pipe;
  texture('map',sky);
  return (time,x,y,hover) => {
    gl.uniform1f(uniforms.time,time);
    gl.uniform2f(uniforms.pointer,x,y);
    gl.uniform1f(uniforms.hover,hover);
    draw();
  };
}
