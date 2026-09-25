import * as THREE from 'three';
import { DRUM_PALETTE } from './palette';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { DRUM, DRUM_RIBS, RIB_RADIUS, RIB_THICKNESS, MAX_FLIGHT, MAX_TICKETS, TicketWorld, initializePhysics } from './physics';
import { createDecorations, createCurvedPaperGeometry, createPaperMaterial } from './decorations';
import { createTicketFlightPath, type FlightLayout } from './flight-path';

export type Quality = 'auto' | 'high' | 'low';
/** `flightSource` supplies the launch button when it is not a `.dp-fly` sibling of the host (the homepage purchase strip). */
type Callbacks = { onReady: () => void; onArrive: (count: number) => void; onComplete: () => void; onError: () => void; onSpinChange: (value: boolean) => void; flightSource?: () => DOMRect | null | undefined };
export type DrumExperience = { fly: (quantity: number, from: DOMRect) => boolean; reset: () => void; setPaused: (value: boolean) => void; setReducedMotion: (value: boolean) => void; setQuality: (value: Quality) => void; dispose: () => void };
type Flight = { path: THREE.CubicBezierCurve3; ordinal: number; entryRotation: THREE.Quaternion; delay: number; duration: number; spin: THREE.Vector3; lime: boolean; landed: boolean; position: THREE.Vector3; rotation: THREE.Quaternion };

function glassPatch(x0: number, x1: number, start: number, end: number) {
  const positions: number[] = [], normals: number[] = [], indices: number[] = [];
  const steps = Math.max(8, Math.ceil((end - start) * 20));
  for (let i = 0; i <= steps; i++) {
    const phi = start + (end - start) * i / steps;
    for (const x of [x0, x1]) {
      positions.push(x, DRUM.centerY + DRUM.radius * Math.cos(phi), DRUM.radius * Math.sin(phi));
      normals.push(0, Math.cos(phi), Math.sin(phi));
    }
    if (i < steps) { const j = i * 2; indices.push(j, j + 1, j + 2, j + 1, j + 3, j + 2); }
  }
  const geo = new THREE.BufferGeometry(); geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3)); geo.setIndex(indices); return geo;
}

export async function createDrumExperience(host: HTMLDivElement, callbacks: Callbacks): Promise<DrumExperience> {
  await initializePhysics();
  const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, powerPreference: 'high-performance' });
  renderer.setClearColor(DRUM_PALETTE.background, 0); renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.NeutralToneMapping; renderer.toneMappingExposure = 0.86;
  renderer.shadowMap.enabled = true; renderer.shadowMap.type = THREE.PCFShadowMap;
  const canvas = renderer.domElement;
  canvas.tabIndex = 0; canvas.setAttribute('role', 'img');
  canvas.setAttribute('aria-label', 'Interactive 3D raffle drum. Drag horizontally or use arrow keys to look around.');
  host.appendChild(canvas);
  const scene = new THREE.Scene(); scene.background = new THREE.Color(DRUM_PALETTE.background);
  const camera = new THREE.PerspectiveCamera(32, 1, 0.1, 80);
  const pmrem = new THREE.PMREMGenerator(renderer);
  const room = new RoomEnvironment(); const environment = pmrem.fromScene(room, 0.03);
  scene.environment = environment.texture; scene.environmentIntensity = 0.72;
  room.dispose(); pmrem.dispose();
  const physics = new TicketWorld();
  const root = new THREE.Group(); scene.add(root);
  const lookAt = new THREE.Vector3(0, 1.8, 0);
  let yaw = 0.55, pitch = 0.23, targetYaw = yaw, targetPitch = pitch;
  let width = 1, height = 1, mobile = false, distance = 12, paused = false, reduced = false, quality: Quality = 'auto';
  let disposed = false, visible = true, running = true, frame = 0, lastTime = 0, elapsed = 0, accumulator = 0;
  let routeDirty = false;
  let busy = false, arrivals = 0, flightTime = 0, settleTime = 0, flights: Flight[] = [];
  let hatchOpen = 0, dirty = true, degraded = false, measuredFrames = 0, measuredTime = 0;
  const geometries = new Set<THREE.BufferGeometry>(); const materials = new Set<THREE.Material>(); const textures = new Set<THREE.Texture>();
  const trackGeometry = <T extends THREE.BufferGeometry>(v: T): T => { geometries.add(v); return v; };
  const trackMaterial = <T extends THREE.Material>(v: T): T => { materials.add(v); return v; };
  const ink = trackMaterial(new THREE.MeshStandardMaterial({ color: DRUM_PALETTE.ink, roughness: 0.27, metalness: 0.36 }));
  const metal = trackMaterial(new THREE.MeshStandardMaterial({ color: DRUM_PALETTE.metal, roughness: 0.19, metalness: 0.92 }));
  const darkMetal = trackMaterial(new THREE.MeshStandardMaterial({ color: DRUM_PALETTE.darkMetal, roughness: 0.28, metalness: 0.85 }));
  const lime = trackMaterial(new THREE.MeshPhysicalMaterial({ color: DRUM_PALETTE.paperLime, roughness: 0.31, clearcoat: 0.45 }));
  // The chamber has several nested surfaces. A thin clear shell keeps the paper
  // legible without stacking screen-space transmission buffers over one another.
  const glass = trackMaterial(new THREE.MeshPhysicalMaterial({ color: '#fffaf0', roughness: 0.075, metalness: 0.05, transparent: true, opacity: 0.13, depthWrite: false, ior: 1.45, envMapIntensity: 0.9, clearcoat: 0.5, side: THREE.DoubleSide }));
  const dark = trackMaterial(new THREE.MeshStandardMaterial({ color: '#141809', roughness: 0.5 }));
  const mesh = (geometry: THREE.BufferGeometry, material: THREE.Material, parent: THREE.Object3D = root) => {
    const object = new THREE.Mesh(trackGeometry(geometry), material); parent.add(object); return object;
  };
  const box = (w: number, h: number, d: number, radius: number, material: THREE.Material, x: number, y: number, z: number) => {
    const object = mesh(new RoundedBoxGeometry(w, h, d, 3, radius), material); object.position.set(x, y, z); object.castShadow = true; object.receiveShadow = true; return object;
  };
  const rod = (a: THREE.Vector3, b: THREE.Vector3, radius: number, material: THREE.Material) => {
    const object = mesh(new THREE.CylinderGeometry(radius, radius, a.distanceTo(b), 18), material);
    object.position.copy(a).add(b).multiplyScalar(0.5); object.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), b.clone().sub(a).normalize()); object.castShadow = true; return object;
  };
  box(4.02, 0.45, 2.3, 0.16, ink, 0, 0.30, 0);
  box(3.84, 0.06, 2.15, 0.025, metal, 0, 0.55, 0);
  box(3.5, 0.08, 1.93, 0.025, dark, 0, 0.085, 0);
  for (const x of [-1.77, 1.77]) {
    for (const z of [-0.92, 0.92]) {
      rod(new THREE.Vector3(x, 0.59, z), new THREE.Vector3(x, DRUM.centerY, 0), 0.041, metal);
      box(0.24, 0.065, 0.24, 0.018, darkMetal, x, 0.62, z);
    }
    rod(new THREE.Vector3(x - 0.11, DRUM.centerY, 0), new THREE.Vector3(x + 0.11, DRUM.centerY, 0), 0.15, metal);
  }
  rod(new THREE.Vector3(-1.85, DRUM.centerY, 0), new THREE.Vector3(2.03, DRUM.centerY, 0), 0.067, metal);
  const rotatingStart = root.children.length;
  for (const x of [-DRUM.halfLength, DRUM.halfLength]) {
    const edge = mesh(new THREE.TorusGeometry(DRUM.radius, 0.029, 12, 112), metal); edge.rotation.y = Math.PI / 2; edge.position.set(x, DRUM.centerY, 0);
    const inner = mesh(new THREE.TorusGeometry(DRUM.radius - 0.048, 0.011, 8, 112), darkMetal); inner.rotation.y = Math.PI / 2; inner.position.set(x, DRUM.centerY, 0);
    const disc = mesh(new THREE.CircleGeometry(DRUM.radius - 0.01, 96), glass); disc.rotation.y = Math.PI / 2; disc.position.set(x, DRUM.centerY, 0);
  }
  const gap = 0.29;
  mesh(glassPatch(-DRUM.halfLength, -DRUM.gateHalfWidth, 0, Math.PI * 2), glass);
  mesh(glassPatch(DRUM.gateHalfWidth, DRUM.halfLength, 0, Math.PI * 2), glass);
  mesh(glassPatch(-DRUM.gateHalfWidth, DRUM.gateHalfWidth, gap, Math.PI * 2 - gap), glass);
  const hatch = new THREE.Group(); root.add(hatch); hatch.position.set(0, DRUM.centerY + DRUM.radius * Math.cos(gap), -DRUM.radius * Math.sin(gap));
  const lid = mesh(new RoundedBoxGeometry(1.09, 0.022, 0.83, 2, 0.01), glass, hatch); lid.position.set(0, 0, 0.41);
  for (const x of [-0.55, 0.55]) {
    const strip = mesh(new THREE.BoxGeometry(0.018, 0.026, 0.85), metal, hatch); strip.position.set(x, 0, 0.41);
  }
  for (const z of [0, 0.83]) { const strip = mesh(new THREE.BoxGeometry(1.11, 0.026, 0.018), metal, hatch); strip.position.set(0, 0, z); }
  const latch = mesh(new RoundedBoxGeometry(0.2, 0.04, 0.11, 2, 0.014), lime, hatch); latch.position.set(0, 0.025, 0.78);
  rod(new THREE.Vector3(1.88, DRUM.centerY, 0), new THREE.Vector3(2.08, DRUM.centerY, 0), 0.13, metal);
  rod(new THREE.Vector3(2.09, DRUM.centerY, 0), new THREE.Vector3(2.09, DRUM.centerY - 0.42, 0.18), 0.043, metal);
  rod(new THREE.Vector3(2.09, DRUM.centerY - 0.42, 0.18), new THREE.Vector3(2.35, DRUM.centerY - 0.42, 0.18), 0.12, lime);
  rod(new THREE.Vector3(2.35, DRUM.centerY - 0.42, 0.18), new THREE.Vector3(2.355, DRUM.centerY - 0.42, 0.18), 0.042, dark);
  const seamMaterial = trackMaterial(new THREE.MeshStandardMaterial({ color: '#aab49b', metalness: 0.65, roughness: 0.25, transparent: true, opacity: 0.65 }));
  for (const angle of [2.2, 4.25]) {
    const y = DRUM.centerY + (DRUM.radius + 0.004) * Math.cos(angle), z = (DRUM.radius + 0.004) * Math.sin(angle);
    rod(new THREE.Vector3(-DRUM.halfLength,y,z),new THREE.Vector3(DRUM.halfLength,y,z),0.009,seamMaterial);
  }
  for (const x of [-DRUM.halfLength - 0.022,DRUM.halfLength + 0.022]) for (let i=0;i<6;i++) {
    const angle=i*Math.PI/3+.2;
    const bolt=mesh(new THREE.CylinderGeometry(0.037,0.037,0.019,6),darkMetal);
    bolt.rotation.z=Math.PI/2;bolt.position.set(x,DRUM.centerY+DRUM.radius*Math.cos(angle),DRUM.radius*Math.sin(angle));
  }
  for (const angle of DRUM_RIBS) {
    const rib=mesh(new THREE.CylinderGeometry(RIB_THICKNESS,RIB_THICKNESS,(DRUM.halfLength-.10)*2,16),glass);
    rib.position.set(0,DRUM.centerY+RIB_RADIUS*Math.cos(angle),RIB_RADIUS*Math.sin(angle));rib.rotation.z=Math.PI/2;
  }
  const rotatingParts=root.children.slice(rotatingStart);
  const rotor=new THREE.Group();rotor.position.y=DRUM.centerY;root.add(rotor);
  for(const part of rotatingParts)rotor.attach(part);

  const key = new THREE.DirectionalLight('#fffaf1', 3.1); key.position.set(-3, 7, 5); key.castShadow = true;
  key.shadow.mapSize.set(1024, 1024); key.shadow.camera.left = -6; key.shadow.camera.right = 6; key.shadow.camera.top = 7; key.shadow.camera.bottom = -4;
  key.shadow.normalBias = 0.04; key.shadow.bias = -0.0001; key.shadow.radius = 4; root.add(key);
  const fill = new THREE.DirectionalLight('#ffffff', 0.65); fill.position.set(4, 4, -4); root.add(fill);
  scene.add(new THREE.HemisphereLight('#f9fcff', '#7b7667', 0.8));
  const floor = mesh(new THREE.PlaneGeometry(80, 80), trackMaterial(new THREE.ShadowMaterial({ color: '#35351b', opacity: 0.18 })));
  floor.rotation.x = -Math.PI / 2; floor.position.y = 0.025; floor.receiveShadow = true;
  // Broad contact shadow keeps the object grounded even in the light rendering tier.
  const shadowCanvas = document.createElement('canvas'); shadowCanvas.width = shadowCanvas.height = 128;
  const shadowContext = shadowCanvas.getContext('2d')!;
  const gradient = shadowContext.createRadialGradient(64, 64, 4, 64, 64, 64); gradient.addColorStop(0, 'rgba(51,47,21,.28)'); gradient.addColorStop(0.5, 'rgba(51,47,21,.12)'); gradient.addColorStop(1, 'rgba(51,47,21,0)');
  shadowContext.fillStyle = gradient; shadowContext.fillRect(0, 0, 128, 128);
  const shadowTexture = new THREE.CanvasTexture(shadowCanvas); textures.add(shadowTexture);
  const shadow = mesh(new THREE.PlaneGeometry(6.3, 4.1), trackMaterial(new THREE.MeshBasicMaterial({ map: shadowTexture, transparent: true, depthWrite: false })));
  shadow.rotation.x = -Math.PI / 2; shadow.position.y = 0.03;

  const logoTexture = await new THREE.TextureLoader().loadAsync('/playpot/step-tickets.png').catch(() => null);
  if (!logoTexture) {
    for (const geometry of geometries) geometry.dispose();
    for (const material of materials) material.dispose();
    for (const texture of textures) texture.dispose();
    renderer.dispose(); environment.dispose(); physics.dispose(); canvas.remove();
    throw new Error('Ticket artwork could not be loaded');
  }
  textures.add(logoTexture);
  const ticketGeo = trackGeometry(createCurvedPaperGeometry({ w: .32, h: .22, halfThickness: .005, strength: .28, cols: 18, rows: 12, morph: false }));
  const paper = trackMaterial(createPaperMaterial('#ffffff', logoTexture, true));
  const tickets = new THREE.InstancedMesh(ticketGeo, paper, MAX_TICKETS + 2);
  tickets.frustumCulled = false; tickets.castShadow = true; tickets.receiveShadow = true;
  tickets.instanceMatrix.setUsage(THREE.DynamicDrawUsage); root.add(tickets);
  const badge = mesh(ticketGeo, trackMaterial(createPaperMaterial(DRUM_PALETTE.paperLime, logoTexture, true)));
  badge.position.set(0, .31, 1.167); badge.scale.setScalar(.85);
  const decorations = createDecorations(logoTexture, shadowTexture); root.add(decorations.group);
  const dieButton = document.createElement('button');
  dieButton.className = 'dp-die-hit'; dieButton.type = 'button';
  dieButton.setAttribute('aria-label', 'Play with the dice');
  const dieHint = document.createElement('span'); dieHint.className = 'dp-die-hint'; dieHint.textContent = 'Give it a tumble'; dieButton.append(dieHint);
  const dieAnnouncement = document.createElement('span'); dieAnnouncement.className = 'dp-sr-only';
  dieAnnouncement.setAttribute('role', 'status'); dieAnnouncement.setAttribute('aria-live', 'polite');
  host.append(dieButton, dieAnnouncement);
  const drumButton=document.createElement('button');drumButton.className='dp-drum-hit';drumButton.type='button';
  drumButton.setAttribute('aria-label','Turn the raffle drum');
  drumButton.setAttribute('aria-description','A decorative two-turn spin. Does not start a draw.');
  const drumHint=document.createElement('span');drumHint.className='dp-drum-hint';drumHint.textContent='Give the drum a turn';drumButton.append(drumHint);
  const drumAnnouncement=document.createElement('span');drumAnnouncement.className='dp-sr-only';drumAnnouncement.setAttribute('role','status');drumAnnouncement.setAttribute('aria-live','polite');
  host.append(drumButton,drumAnnouncement);
  const drumCorner=new THREE.Vector3();
  let suppressDrumClick=false,drumFeedback=0;
  function updateDrumTarget(){
    let left=Infinity,right=-Infinity,top=Infinity,bottom=-Infinity;
    for(const x of [-DRUM.halfLength,2.4])for(const y of [-DRUM.radius,DRUM.radius])for(const z of [-DRUM.radius,DRUM.radius]){
      drumCorner.set(x,DRUM.centerY+y,z).project(camera);
      const px=(drumCorner.x+1)*width/2,py=(1-drumCorner.y)*height/2;
      left=Math.min(left,px);right=Math.max(right,px);top=Math.min(top,py);bottom=Math.max(bottom,py);
    }
    drumButton.style.left=`${(left+right)/2}px`;drumButton.style.top=`${(top+bottom)/2}px`;
    drumButton.style.width=`${right-left}px`;drumButton.style.height=`${bottom-top}px`;
    const unavailable=busy||physics.spin.active||(paused&&!reduced);
    drumButton.setAttribute('aria-disabled',String(unavailable));drumButton.setAttribute('aria-busy',String(physics.spin.active));
    drumHint.textContent=physics.spin.active?(paused?'Paused · resume to continue':'A little spin…'):busy?'Let the tickets land first':paused&&!reduced?'Resume to play':reduced?'Reduced motion is on':'Give the drum a turn';
    drumButton.dataset.state=physics.spin.active?'turning':'ready';
    host.dataset.drumState=physics.spin.active?'turning':'resting';host.dataset.drumAngle=physics.spin.angle.toFixed(4);
    host.dataset.drumTime=physics.spin.elapsed.toFixed(3);host.dataset.drumCycles=String(physics.spin.cycles);host.dataset.drumFeedback=String(drumFeedback);
  }
  function turnDrum(event:MouseEvent){
    if(event.detail>0&&suppressDrumClick){suppressDrumClick=false;return;}
    if(disposed||busy||physics.spin.active||(paused&&!reduced))return;
    if(event.detail>0){
      const rect=host.getBoundingClientRect();
      raycaster.setFromCamera(new THREE.Vector2((event.clientX-rect.left)/width*2-1,1-(event.clientY-rect.top)/height*2),camera);
      if(!raycaster.intersectObject(rotor,true).length)return;
    }
    drumFeedback++;
    if(reduced)drumAnnouncement.textContent=`The drum is ready. Reduced motion is on. Interaction ${drumFeedback}.`;
    else if(physics.startSpin()){callbacks.onSpinChange(true);decorations.gust(.45);drumAnnouncement.textContent='The drum is turning.';}
    dirty=true;schedule();
  }
  drumButton.addEventListener('click',turnDrum);
  let suppressDieClick = false, dieFeedback = 0;
  function updateDieTarget() {
    const box = decorations.screenBounds(camera, width, height);
    dieButton.style.left = `${box.x}px`; dieButton.style.top = `${box.y}px`;
    dieButton.style.width = `${box.width}px`; dieButton.style.height = `${box.height}px`;
    dieButton.setAttribute('aria-disabled', String((paused && !reduced) || decorations.motion.active));
    dieButton.setAttribute('aria-busy', String(decorations.motion.active));
    dieButton.dataset.state = decorations.motion.active ? 'rolling' : paused && !reduced ? 'paused' : 'ready';
    dieHint.textContent = decorations.motion.active ? 'A little tumble…' : paused && !reduced ? 'Resume to play' : reduced ? 'Give it a nudge' : 'Give it a tumble';
    host.dataset.dieState = decorations.motion.active ? 'rolling' : 'resting';
    host.dataset.dieRolls = String(decorations.motion.rolls);
    host.dataset.dieTime = decorations.motion.elapsed.toFixed(3);
    host.dataset.dieFeedback = String(dieFeedback);
    host.dataset.diePosition = decorations.motion.position.toArray().map(v => v.toFixed(3)).join(',');
  }
  function playDie(event: MouseEvent) {
    if (event.detail > 0 && suppressDieClick) { suppressDieClick = false; return; }
    if (disposed || paused && !reduced || decorations.motion.active) return;
    dieFeedback++;
    if (reduced) {
      dieAnnouncement.textContent = `A little nudge. Reduced motion is on. Interaction ${dieFeedback}.`;
    } else if (decorations.motion.start()) {
      decorations.gust(0.85); dieAnnouncement.textContent = 'A little tumble…';
    }
    dirty = true; schedule();
  }
  const dieEnter = (event: PointerEvent) => { if (event.pointerType !== 'touch') decorations.setDieHover(true); };
  const dieLeave = () => { decorations.setDieHover(false); };
  const dieFocus = () => { decorations.setDieHover(true); };
  dieButton.addEventListener('click', playDie); dieButton.addEventListener('pointerenter', dieEnter); dieButton.addEventListener('pointerleave', dieLeave);
  dieButton.addEventListener('focus', dieFocus); dieButton.addEventListener('blur', dieLeave);
  const matrix = new THREE.Matrix4(), paperColor = new THREE.Color();
  const unitScale = new THREE.Vector3(1,1,1), position = new THREE.Vector3(), rotation = new THREE.Quaternion();
  const colorLime = new THREE.Color(DRUM_PALETTE.paperLime), colorCream = new THREE.Color(DRUM_PALETTE.paperCream);
  function writeTicket(index: number, p: THREE.Vector3, q: THREE.Quaternion, isLime: boolean, scale = unitScale) {
    matrix.compose(p,q,scale); tickets.setMatrixAt(index,matrix);
    paperColor.copy(isLime?colorLime:colorCream).multiplyScalar(.94 + (index * 13 % 17) / 16 * .10);
    tickets.setColorAt(index,paperColor);
  }
  function updateTickets() {
    let index=0;
    for(const ticket of physics.tickets){const p=ticket.body.translation(),q=ticket.body.rotation(); position.set(p.x,p.y,p.z);rotation.set(q.x,q.y,q.z,q.w);writeTicket(index++,position,rotation,ticket.lime);}
    for(const flight of flights)if(!flight.landed&&flightTime>=flight.delay)writeTicket(index++,flight.position,flight.rotation,flight.lime);
    tickets.count=index; tickets.instanceMatrix.needsUpdate=true;
    if(tickets.instanceColor)tickets.instanceColor.needsUpdate=true;
  }
  function updateCamera() {
    yaw=THREE.MathUtils.lerp(yaw,targetYaw,.13); pitch=THREE.MathUtils.lerp(pitch,targetPitch,.13);
    camera.position.set(Math.sin(yaw)*Math.cos(pitch)*distance,1.8+Math.sin(pitch)*distance,Math.cos(yaw)*Math.cos(pitch)*distance); camera.lookAt(lookAt);camera.updateMatrixWorld();
  }
  function configureQuality() {
    const light=quality==='low'||(quality==='auto'&&(mobile||degraded));
    renderer.setPixelRatio(Math.min(devicePixelRatio,light?1.15:1.7)); renderer.setSize(width,height,false);
    renderer.shadowMap.enabled=!light;key.castShadow=!light;glass.roughness=light?.10:.075;
    host.dataset.quality=light?'light':'high';dirty=true;
  }
  function resize() {
    const rect=host.getBoundingClientRect();
    // Hidden/transitional layout sizes must not send the camera past its far plane.
    if(rect.width<2||rect.height<2)return;
    width=rect.width;height=rect.height;mobile=width<=760;
    const aspect=width/height;
    camera.aspect=aspect;
    if(mobile){
      const viewWidth=7.0*Math.max(1,width/400),viewHeight=viewWidth/aspect;
      distance=viewHeight/(2*Math.tan(THREE.MathUtils.degToRad(16)));
      camera.setViewOffset(width,height,0,height*(.5-3.05/viewHeight),width,height);
    }else{
      const layoutScale=Math.min(1,(width-390)/600);
      distance=6.4/(layoutScale*2*Math.tan(THREE.MathUtils.degToRad(16)));
      camera.setViewOffset(width,height,-width*.215,0,width,height);
    }
    camera.updateProjectionMatrix();configureQuality();dirty=true;routeDirty=true;
  }
  const raycaster=new THREE.Raycaster();
  function flightLayout(from?: DOMRect): FlightLayout {
    const bounds=host.getBoundingClientRect(), parent=host.parentElement!;
    const local=(rect:DOMRect)=>({left:rect.left-bounds.left,top:rect.top-bounds.top,right:rect.right-bounds.left,bottom:rect.bottom-bounds.top,width:rect.width,height:rect.height});
    return { source:local(from??callbacks.flightSource?.()??parent.querySelector('.dp-fly')!.getBoundingClientRect()),
      mobile };
  }
  function recordFlightRoute(){
    if(!flights.length)return;
    host.dataset.flightRoute=JSON.stringify(flights[0].path.getPoints(60).map(point=>{point.project(camera);return [Math.round((point.x+1)*width/2),Math.round((1-point.y)*height/2)];}));
  }
  function clearFlight(){flights=[];busy=false;arrivals=0;flightTime=0;settleTime=0;hatchOpen=0;physics.reset();dirty=true;}
  function fly(quantity:number,from:DOMRect){
    if(disposed||busy||physics.spin.active||!Number.isSafeInteger(quantity)||quantity<1||quantity>MAX_FLIGHT)return false;
    clearFlight();paused=reduced;busy=true;decorations.gust(0.65);
    const layout=flightLayout(from);
    for(let i=0;i<quantity;i++){
      const path=createTicketFlightPath(camera,width,height,layout,i);
      const entryRotation=new THREE.Quaternion().setFromEuler(new THREE.Euler(Math.PI/2,.1,Math.sin(i)*.25));
      flights.push({path,ordinal:i,entryRotation,delay:.22+i*.075,duration:1.8+(i%4)*.07,
        spin:new THREE.Vector3(.5+i*.51,.3+i*.8,-.8+i*.13),lime:i%3!==1,landed:false,
        position:path.getPoint(0),rotation:new THREE.Quaternion()});
    }
    routeDirty=false;recordFlightRoute();
    dirty=true;schedule();return true;
  }
  function land(flight:Flight){
    flight.landed=true;
    const p=flight.path.getPoint(1),q=flight.entryRotation;
    const body=physics.add(p.x,p.y,p.z,flight.lime,q);
    body?.setLinvel({x:Math.sin(arrivals)*.25,y:-1.6,z:.15},true);
    body?.setAngvel({x:.8,y:Math.sin(arrivals)*2,z:.6},true);
    arrivals++;callbacks.onArrive(arrivals);
  }
  function animate(time:number){
    frame=0;if(disposed||!running||!visible)return;
    const dt=Math.min((time-(lastTime||time))/1000,.05);lastTime=time;
    const movingCamera=Math.abs(yaw-targetYaw)+Math.abs(pitch-targetPitch)>.0002;
    updateCamera();
    if(busy&&(routeDirty||movingCamera)){
      const layout=flightLayout();
      for(const flight of flights)if(!flight.landed)flight.path=createTicketFlightPath(camera,width,height,layout,flight.ordinal);
      recordFlightRoute();routeDirty=false;
    }
    if(!paused){elapsed+=dt;if(busy)flightTime+=dt;}
    if(reduced&&busy){for(const flight of flights)if(!flight.landed)land(flight);for(let i=0;i<160;i++)physics.step();busy=false;flights=[];callbacks.onComplete();dirty=true;}
    if(busy&&!paused){
      for(const flight of flights){if(flight.landed||flightTime<flight.delay)continue;const p=Math.min(1,(flightTime-flight.delay)/flight.duration);flight.path.getPoint(p,flight.position);flight.rotation.setFromEuler(new THREE.Euler(flight.spin.x+p*4,flight.spin.y+p*3,flight.spin.z+p*1.8));flight.rotation.slerp(flight.entryRotation,THREE.MathUtils.smoothstep(p,.72,.98));if(p===1)land(flight);}
      if(arrivals===flights.length){settleTime+=dt;if(settleTime>1.5){busy=false;flights=[];callbacks.onComplete();}}
    }
    physics.setGateOpen(busy&&arrivals<flights.length);
    const wasSpinning=physics.spin.active;
    if(!paused){accumulator+=dt;let steps=0;while(accumulator>=1/60&&steps<3){physics.step();accumulator-=1/60;steps++;}}
    if(wasSpinning&&!physics.spin.active){callbacks.onSpinChange(false);drumAnnouncement.textContent='Two turns complete. The tickets are settling.';}
    if(!paused||dirty||movingCamera){
      const hatchTarget=busy&&arrivals<flights.length?1:0;
      if(!paused||reduced)hatchOpen=THREE.MathUtils.lerp(hatchOpen,hatchTarget,reduced?1:.12);
      hatch.rotation.x=-hatchOpen*1.2;
      rotor.rotation.x=physics.spin.angle;
      updateTickets();
      if(decorations.update(dt,elapsed,paused,reduced,camera))dieAnnouncement.textContent='The dice has settled. Play again.';
      updateDieTarget();updateDrumTarget();renderer.render(scene,camera);dirty=false;
      host.dataset.ticketCount=String(physics.tickets.length);host.dataset.flights=String(busy?flights.length-arrivals:0);host.dataset.arrived=String(arrivals);
      host.dataset.yaw=yaw.toFixed(3);host.dataset.drawCalls=String(renderer.info.render.calls);
      host.dataset.cameraPose=[...camera.position.toArray(),pitch,width,height].map(v=>v.toFixed(3)).join(',');
      if(quality==='auto'&&!mobile&&!degraded&&dt>0){measuredFrames++;measuredTime+=dt;if(measuredFrames>=90){if(measuredTime/measuredFrames>.028){degraded=true;configureQuality();}measuredFrames=0;measuredTime=0;}}
    }
    if(!paused||busy&&reduced||movingCamera)schedule();
  }
  function schedule(){if(!frame&&!disposed&&running&&visible)frame=requestAnimationFrame(animate);}
  function visibility(){running=!document.hidden;lastTime=0;if(!running){cancelAnimationFrame(frame);frame=0;}else{dirty=true;schedule();}}
  const observer=new ResizeObserver(()=>{resize();schedule();});observer.observe(host);
  const intersection=new IntersectionObserver(entries=>{visible=entries[0]?.isIntersecting??true;lastTime=0;if(!visible){cancelAnimationFrame(frame);frame=0;}else{dirty=true;schedule();}},{threshold:0});intersection.observe(host);
  document.addEventListener('visibilitychange',visibility);
  let drag:{x:number;y:number;yaw:number;pitch:number;id:number;moved:boolean}|null=null;
  const pointerDown=(event:PointerEvent)=>{if(event.button!==0||!event.isPrimary)return;suppressDieClick=false;suppressDrumClick=false;drag={x:event.clientX,y:event.clientY,yaw:targetYaw,pitch:targetPitch,id:event.pointerId,moved:false};(event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);};
  const pointerMove=(event:PointerEvent)=>{
    if(event.pointerType!=='touch') {const rect=host.getBoundingClientRect();decorations.setPointer((event.clientX-rect.left)/width*2-1,1-(event.clientY-rect.top)/height*2);}
    if(!drag||event.pointerId!==drag.id)return;
    if(Math.hypot(event.clientX-drag.x,event.clientY-drag.y)>7)drag.moved=true;
    if(!drag.moved)return;
    targetYaw=THREE.MathUtils.clamp(drag.yaw-(event.clientX-drag.x)*.004,-.35,1.12);targetPitch=THREE.MathUtils.clamp(drag.pitch+(event.clientY-drag.y)*.0016,.08,.43);dirty=true;schedule();
  };
  const pointerUp=()=>{suppressDieClick=suppressDrumClick=drag?.moved??false;drag=null;};
  const pointerCancel=()=>{suppressDieClick=suppressDrumClick=true;drag=null;};
  const pointerLeave=()=>{decorations.setPointer(10,10);};
  const keyDown=(event:KeyboardEvent)=>{if(!['ArrowLeft','ArrowRight','ArrowUp','ArrowDown','Home'].includes(event.key))return;event.preventDefault();if(event.key==='Home'){targetYaw=.55;targetPitch=.23;}else if(event.key==='ArrowLeft')targetYaw=Math.max(-.35,targetYaw-.10);else if(event.key==='ArrowRight')targetYaw=Math.min(1.12,targetYaw+.10);else if(event.key==='ArrowUp')targetPitch=Math.min(.43,targetPitch+.05);else targetPitch=Math.max(.08,targetPitch-.05);dirty=true;schedule();};
  const contextLost=(event:Event)=>{event.preventDefault();running=false;cancelAnimationFrame(frame);frame=0;callbacks.onError();};
  for(const target of [canvas,dieButton,drumButton] as HTMLElement[]){target.addEventListener('pointerdown',pointerDown);target.addEventListener('pointermove',pointerMove);target.addEventListener('pointerup',pointerUp);target.addEventListener('pointercancel',pointerCancel);target.addEventListener('pointerleave',pointerLeave);}
  canvas.addEventListener('keydown',keyDown);canvas.addEventListener('webglcontextlost',contextLost);
  resize();updateCamera();updateTickets();decorations.update(0,0,false,false,camera);updateDieTarget();updateDrumTarget();renderer.render(scene,camera);callbacks.onReady();schedule();
  return {
    fly,
    reset(){if(disposed)return;clearFlight();callbacks.onSpinChange(false);drumAnnouncement.textContent='';drumFeedback=0;decorations.reset();dieAnnouncement.textContent='';dieFeedback=0;targetYaw=.55;targetPitch=.23;dirty=true;schedule();},
    setPaused(value){paused=value;lastTime=0;dirty=true;schedule();},
    setReducedMotion(value){reduced=value;paused=value;if(value){decorations.motion.finish();physics.cancelSpin();callbacks.onSpinChange(false);}lastTime=0;dirty=true;schedule();},
    setQuality(value){quality=value;configureQuality();schedule();},
    dispose(){
      if(disposed)return;disposed=true;cancelAnimationFrame(frame);observer.disconnect();intersection.disconnect();document.removeEventListener('visibilitychange',visibility);
      for(const target of [canvas,dieButton,drumButton] as HTMLElement[]){target.removeEventListener('pointerdown',pointerDown);target.removeEventListener('pointermove',pointerMove);target.removeEventListener('pointerup',pointerUp);target.removeEventListener('pointercancel',pointerCancel);target.removeEventListener('pointerleave',pointerLeave);}
      drumButton.removeEventListener('click',turnDrum);drumButton.remove();drumAnnouncement.remove();
      dieButton.removeEventListener('click',playDie);dieButton.removeEventListener('pointerenter',dieEnter);dieButton.removeEventListener('pointerleave',dieLeave);dieButton.removeEventListener('focus',dieFocus);dieButton.removeEventListener('blur',dieLeave);
      canvas.removeEventListener('keydown',keyDown);canvas.removeEventListener('webglcontextlost',contextLost);
      decorations.dispose();physics.dispose();for(const geo of geometries)geo.dispose();for(const material of materials)material.dispose();for(const texture of textures)texture.dispose();environment.dispose();renderer.dispose();renderer.forceContextLoss();canvas.remove();dieButton.remove();dieAnnouncement.remove();
    },
  };
}
