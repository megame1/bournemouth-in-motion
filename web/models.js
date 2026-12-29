import * as THREE from '/lib/three.module.js';

// Each model is boxes [length, width, height, x, y, z-base, colour]; metres, facing +x. 'T' takes the mode colour.
const GLASS = 0x1b2b33, TYRE = 0x15191b, WHITE = 0xf4f6f5;
const wheels = xs => xs.flatMap(x => [[1, .35, 1, x, 1.15, 0, TYRE], [1, .35, 1, x, -1.15, 0, TYRE]]);
const lamps = (x, y, z) => [[.12, .45, .3, x, y, z, 0xfff3c4], [.12, .45, .3, x, -y, z, 0xfff3c4], [.12, .4, .3, -x, y, z, 0xd4291f], [.12, .4, .3, -x, -y, z, 0xd4291f]];
const PARTS = {
  bus: [[10.9, 2.5, 1.2, 0, 0, .35, 'T'], [10.7, 2.54, .85, 0, 0, 1.5, GLASS], [10.9, 2.5, .55, 0, 0, 2.3, 'T'], [10.7, 2.54, .8, 0, 0, 2.85, GLASS], [10.9, 2.5, .5, 0, 0, 3.65, 'T'], [9.8, 2.1, .08, 0, 0, 4.15, WHITE], ...wheels([3.4, -3]), ...lamps(5.46, .85, .7)],
  coach: [[12.4, 2.5, 1.5, 0, 0, .4, 'T'], [12.2, 2.54, 1, 0, 0, 1.9, GLASS], [12.4, 2.5, .5, 0, 0, 2.9, 'T'], [3, 1.6, .25, -2, 0, 3.4, WHITE], ...wheels([4, -3, -4.3]), ...lamps(6.2, .85, .8)],
  train: [[22.4, 2.75, 1.1, 0, 0, .95, 'T'], [22.4, 2.78, .85, 0, 0, 2.05, GLASS], [22.4, 2.7, .7, 0, 0, 2.9, 'T'], [21.6, 2, .2, 0, 0, 3.6, 0xb9c4c8], [4, 2.2, .7, 7.4, 0, .25, TYRE], [4, 2.2, .7, -7.4, 0, .25, TYRE], [1, 2.84, 1.9, 5.5, 0, 1.05, 0xe8402f], [1, 2.84, 1.9, -5.5, 0, 1.05, 0xe8402f]],
  ferry: [[120, 20, 7, 0, 0, 0, 'T'], [14, 12, 7, 66, 0, 0, 'T'], [104, 19, 6, -4, 0, 7, WHITE], [78, 17, 4, 4, 0, 13, WHITE], [79, 17.3, 1.3, 4, 0, 14.4, GLASS], [16, 20, 4, 34, 0, 17, WHITE], [8, 7, 8, -26, 0, 17, 'T']],
};
PARTS.unknown = PARTS.bus;
export const CAR_GAP = 23.4;

function geometry(parts, tint) {
  const pos = [], nor = [], col = [], c = new THREE.Color();
  for (const [l, w, h, x, y, z, color] of parts) {
    const g = new THREE.BoxGeometry(l, w, h).translate(x, y, z + h / 2).toNonIndexed();
    pos.push(...g.attributes.position.array); nor.push(...g.attributes.normal.array);
    c.set(color === 'T' ? tint : color);
    for (let i = 0; i < 36; i++) col.push(c.r, c.g, c.b);
  }
  const g = new THREE.BufferGeometry();
  for (const [k, a] of [['position', pos], ['normal', nor], ['color', col]]) g.setAttribute(k, new THREE.Float32BufferAttribute(a, 3));
  return g;
}

export class Fleet {
  constructor(colours, max = 900) {
    this.scene = new THREE.Scene();
    this.ambient = new THREE.HemisphereLight(0xffffff, 0xc4ccca, 2);
    this.ambient.position.set(0, 0, 1);
    this.sun = new THREE.DirectionalLight(0xffffff, 2);
    this.sun.position.set(-.5, -.8, 1);
    this.scene.add(this.ambient, this.sun);
    this.mesh = {};
    for (const m in PARTS) {
      const mesh = new THREE.InstancedMesh(geometry(PARTS[m], colours[m]), new THREE.MeshLambertMaterial({ vertexColors: true }), max);
      mesh.frustumCulled = false;
      this.scene.add(this.mesh[m] = mesh);
    }
    this.ring = new THREE.Mesh(new THREE.RingGeometry(.82, 1, 48), new THREE.MeshBasicMaterial({ color: 0xffcf4a, side: THREE.DoubleSide }));
    this.scene.add(this.ring);
    this.o = new THREE.Object3D();
    this.max = max;
  }
  begin() { for (const m in this.mesh) this.mesh[m].count = 0; this.ring.visible = false; }
  put(mode, [x, y, a], scale) {
    const mesh = this.mesh[mode];
    if (mesh.count >= this.max) return;
    this.o.position.set(x, y, 0); this.o.rotation.z = a; this.o.scale.setScalar(scale); this.o.updateMatrix();
    mesh.setMatrixAt(mesh.count++, this.o.matrix);
  }
  select([x, y], r) { this.ring.visible = true; this.ring.position.set(x, y, .4); this.ring.scale.setScalar(r); }
  end() { for (const m in this.mesh) this.mesh[m].instanceMatrix.needsUpdate = true; }
}
