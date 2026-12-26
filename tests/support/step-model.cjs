"use strict";
// Writes small STEP models entity by entity, for the STEP reader and export tests. Every method returns the "#n" it wrote.
const real = v => /[.e]/.test(String(v)) ? String(v) : v + ".";
class StepModel {
  constructor() {
    this.n = 100;
    this.lines = ["#1=(LENGTH_UNIT()NAMED_UNIT(*)SI_UNIT(.MILLI.,.METRE.));", "#2=(GEOMETRIC_REPRESENTATION_CONTEXT(3)GLOBAL_UNIT_ASSIGNED_CONTEXT((#1))REPRESENTATION_CONTEXT('',''));"];
  }
  add(record) { this.lines.push("#" + (++this.n) + "=" + record + ";"); return "#" + this.n; }
  point(p) { return this.add(`CARTESIAN_POINT('',(${p.map(real)}))`); }
  dir(d) { return this.add(`DIRECTION('',(${d.map(real)}))`); }
  axes(o = [0, 0, 0], z = [0, 0, 1], x = [1, 0, 0]) { return this.add(`AXIS2_PLACEMENT_3D('',${this.point(o)},${this.dir(z)},${this.dir(x)})`); }
  vertex(p) { return this.add(`VERTEX_POINT('',${this.point(p)})`); }
  line(a, b) { return this.add(`LINE('',${this.point(a)},${this.add(`VECTOR('',${this.dir(a.map((v, k) => b[k] - v))},1.)`)})`); }
  circle(r, ...axes) { return this.add(`CIRCLE('',${this.axes(...axes)},${real(r)})`); }
  edge(a, b, curve) { return this.add(`EDGE_CURVE('',${a},${b},${curve},.T.)`); }
  // Edges are "#n", or "-#n" for one run backwards.
  loop(edges) { return this.add(`EDGE_LOOP('',(${edges.map(e => this.add(`ORIENTED_EDGE('',*,*,${e.replace("-", "")},.${e[0] === "-" ? "F" : "T"}.)`))}))`); }
  polygon(points) {
    const v = points.map(p => this.vertex(p));
    return this.loop(points.map((p, i) => this.edge(v[i], v[(i + 1) % v.length], this.line(p, points[(i + 1) % v.length]))));
  }
  face(surface, loops) { return this.add(`ADVANCED_FACE('',(${loops.map((l, i) => this.add(`FACE_${i ? "" : "OUTER_"}BOUND('',${l},.T.)`))}),${surface},.T.)`); }
  plane(...axes) { return this.add(`PLANE('',${this.axes(...axes)})`); }
  solid(faces) { return this.add(`MANIFOLD_SOLID_BREP('',${this.add(`CLOSED_SHELL('',(${faces}))`)})`); }
  sheet(faces) { return this.add(`SHELL_BASED_SURFACE_MODEL('',(${this.add(`OPEN_SHELL('',(${faces}))`)}))`); }
  shape(items, type = "ADVANCED_BREP_SHAPE_REPRESENTATION") { return this.add(`${type}('',(${items}),#2)`); }
  cube(size = 1, at = [0, 0, 0]) {
    const p = [0, 1, 2, 3, 4, 5, 6, 7].map(i => this.point([(i & 1) ^ (i >> 1 & 1), i >> 1 & 1, i >> 2].map((v, k) => v * size + at[k])));
    const faces = [[0, 3, 2, 1], [4, 5, 6, 7], [0, 1, 5, 4], [1, 2, 6, 5], [2, 3, 7, 6], [3, 0, 4, 7]]
      .map(f => this.add(`FACE('',(${this.add(`FACE_OUTER_BOUND('',${this.add(`POLY_LOOP('',(${f.map(i => p[i])}))`)},.T.)`)}))`));
    return this.add(`FACETED_BREP('',${this.add(`CLOSED_SHELL('',(${faces}))`)})`);
  }
  product(shape, name) {
    const product = this.add(`PRODUCT_DEFINITION('','',${this.add(`PRODUCT_DEFINITION_FORMATION('','',${this.add(`PRODUCT('${name}','${name}','',())`)})`)},$)`);
    this.add(`SHAPE_DEFINITION_REPRESENTATION(${this.add(`PRODUCT_DEFINITION_SHAPE('','',${product})`)},${shape})`);
    return product;
  }
  mapped(shape, ...places) {
    const map = this.add(`REPRESENTATION_MAP(${this.axes()},${shape})`);
    return places.map(p => this.add(`MAPPED_ITEM('',${map},${this.axes(p)})`));
  }
  text() { return "ISO-10303-21;\nHEADER;\nFILE_DESCRIPTION((''),'2;1');\nFILE_NAME('','',(''),(''),'','','');\nFILE_SCHEMA(('AUTOMOTIVE_DESIGN'));\nENDSEC;\nDATA;\n" + this.lines.join("\n") + "\nENDSEC;\nEND-ISO-10303-21;\n"; }
}
module.exports = {StepModel};
