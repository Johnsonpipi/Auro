// Coordinates follow the 1536 × 1024 isometric drawing. The moving parts
// share a single clock so that the feeder, lens and gears stay in sync.
const tau = Math.PI * 2;
function disc(context, x, y, radius, fill) {
  context.beginPath();
  context.arc(x,y,radius,0,tau);
  context.fillStyle = fill;
  context.fill();
}

function gear(context,x,y,radius,teeth,angle) {
  context.save();
  context.translate(x,y);
  context.transform(.66,-.34,0,.94,0,0);
  context.scale(radius,radius);
  context.lineWidth = .021;
  const brass = context.createLinearGradient(0,-1,0,1);
  brass.addColorStop(0,'#f8ba8a');
  brass.addColorStop(.38,'#b06043');
  brass.addColorStop(.8,'#954427');
  brass.addColorStop(1,'#d89159');
  const step = tau / teeth;
  context.rotate(angle);
  context.beginPath();
  for (let i=0; i<teeth; i++) {
    for (const [d,r] of [[0,.91],[.1,1],[.54,1],[.64,.91]]) {
      const a = (i+d)*step;
      context.lineTo(Math.cos(a)*r,Math.sin(a)*r);
    }
  }
  context.closePath();
  context.fillStyle = brass;
  context.strokeStyle = '#4c251c';
  context.fill();
  context.stroke();
  disc(context,0,0,.73,'#513022');
  context.stroke();
  for (let i=0; i<6; i++) {
    context.rotate(tau/6);
    context.fillStyle = brass;
    context.fillRect(0,-.085,.735,.17);
    context.strokeRect(0,-.085,.735,.17);
  }
  disc(context,0,0,.30,brass);
  context.stroke();
  disc(context,0,0,.19,'#e5a05a');
  context.stroke();
  disc(context,-.045,-.06,.076,'#fff0bd');
  context.restore();
}

function marble(context,x,y,r) {
  context.save();
  context.translate(x,y-r*.84);
  context.save();
  context.scale(1.55,.42);
  const shadow = context.createRadialGradient(3,r*2,0,3,r*2,r);
  shadow.addColorStop(0,'#361509aa');
  shadow.addColorStop(1,'#38150b00');
  disc(context,3,r*2,r,shadow);
  context.restore();
  const metal = context.createRadialGradient(-r*.33,-r*.58,0,0,-r*.08,r*1.13);
  ['#fff9ca','#edb66e','#bc6d31','#6b260d','#371908','#ffab52'].forEach((color,i)=>metal.addColorStop(i/5,color));
  disc(context,0,0,r,metal);
  context.lineWidth = 1.7;
  context.strokeStyle = '#462419';
  context.stroke();
  disc(context,-r*.35,-r*.48,r*.135,'white');
  context.restore();
}

export function mechanics(canvas) {
  const ctx = canvas.getContext('2d');
  return function render(time,hover) {
    ctx.clearRect(0,0,canvas.width,canvas.height);
    ctx.save();
    ctx.scale(canvas.width/1536, canvas.height/1024);
    // The globe's contact shadow on the turntable.
    ctx.save();
    ctx.translate(753,222);
    ctx.scale(1,.37);
    const shadow = ctx.createRadialGradient(0,0,8,0,0,112);
    shadow.addColorStop(0,'#381709da');
    shadow.addColorStop(1,'#47281e00');
    disc(ctx,0,0,112,shadow);
    ctx.restore();
    // Meshed gears turn in opposite directions, inversely to their tooth count.
    gear(ctx,924,520,92,36,time*.66);
    gear(ctx,954,639,59,23,-time*.66*36/23);
    for (let i=0;i<2;i++) {
      const u = (time / 4.4 + i*.5)%1;
      const v = (u+.28)%1;
      const r = 24*Math.min(1, u*14, (1-u)*12);
      marble(ctx,223+352*u,262+190*u-36*u*u+9*Math.sin(u*Math.PI),r);
      marble(ctx,1286-289*v,354+148*v-39*v*v,29*Math.min(1,v*12,(1-v)*10));
    }
    // A projection pulse as each new slide reaches the lens.
    const pulse = Math.pow(Math.max(0, Math.cos(time*tau/2.2)),8);
    ctx.globalCompositeOperation = 'screen';
    ctx.globalAlpha = .18 + pulse*.38 + hover*.36;
    const glow = ctx.createRadialGradient(569,515,4,569,515,112);
    glow.addColorStop(0,'#fffae2');
    glow.addColorStop(.42,'#f7d48e');
    glow.addColorStop(1,'#d58e4d00');
    disc(ctx,569,515,112,glow);
    ctx.restore();
  };
}

// A lightweight still lens when a browser or GPU has disabled WebGL.
export function glassFallback(canvas) {
  const ctx = canvas.getContext('2d');
  const r = canvas.width/2;
  ctx.translate(r,r);
  ctx.scale(r/240,r/240);
  const glass = ctx.createRadialGradient(-45,-68,0,0,0,124);
  ['#fff','#a6c7dc','#556883','#182338','#5b3625','#d1a97d'].forEach((c,i)=>glass.addColorStop(i/5,c));
  disc(ctx,0,0,124,glass);
  for (let i=0; i<2; i++) {
    ctx.beginPath();
    ctx.ellipse(0,0,169-i*12,62+i*15,i===0?.33:-.82,0,Math.PI);
    ctx.strokeStyle = '#602911';
    ctx.lineWidth = 14;
    ctx.stroke();
    ctx.lineWidth = 9;
    ctx.strokeStyle = '#d3985a';
    ctx.stroke();
  }
}
