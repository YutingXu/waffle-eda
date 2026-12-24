"use strict";
if (!globalThis.WaffleGeometry && typeof require === "function") require("../../shared/geometry-graphics/geometry.js");
// Coarser grids store objects spanning many fine cells, such as an imported
// perimeter or a long bus. Order always follows the document's item sequence.
// Each level is a WaffleGeometry.boxGrid of entry ids; an entry's box is kept in
// a column, so removal recomputes its cells from the box it was stored with.
globalThis.WaffleSpatial = (() => {
  const overlaps=(b,q)=>b[0]<=q[2] && b[2]>=q[0] && b[1]<=q[3] && b[3]>=q[1];
  const encloses=(a,b)=>a[0]<=b[0] && a[1]<=b[1] && a[2]>=b[2] && a[3]>=b[3];
  const DENSE_ENTRY_LIMIT=131072;
  function create(items,getBox,pitch=4) {
    const {boxGrid,safeCell}=globalThis.WaffleGeometry;
    const entries=new Map(), levels=new Map(), byId=[], freeIds=[];
    let boxes=new Float64Array(64);
    let denseRows=null, denseBox=null;
    let entryCount=0; // The item map can omit older repeated inserts.
    const span=(box,size)=>(Math.floor(box[2]/size)-Math.floor(box[0]/size)+1)*(Math.floor(box[3]/size)-Math.floor(box[1]/size)+1);
    // A cell walk steps by one, which stalls past 2^53: a box is stored at a size where its cells are safe integers.
    const walkable=(box,size)=>box.every(v=>safeCell(Math.floor(v/size)));
    const hit=(e,q)=>{const i=4*e.id;return boxes[i]<=q[2] && boxes[i+2]>=q[0] && boxes[i+1]<=q[3] && boxes[i+3]>=q[1];};
    function store(item,order,entry){
      const box=getBox(item);
      if(!box || !box.every(Number.isFinite))return;
      let size=pitch;
      while(span(box,size)>24||!walkable(box,size))size*=4;
      const id=freeIds.length?freeIds.pop():byId.length;
      if(entry){entry.id=id;entry.size=size;}
      else entry={item,order,id,size};
      byId[id]=entry;
      if(4*id+4>boxes.length){const grown=new Float64Array(2*boxes.length);grown.set(boxes);boxes=grown;}
      boxes[4*id]=box[0];boxes[4*id+1]=box[1];boxes[4*id+2]=box[2];boxes[4*id+3]=box[3];
      let grid=levels.get(size);
      if(!grid)levels.set(size,grid=boxGrid(size));
      grid.insert(id,box[0],box[1],box[2],box[3]);
      denseRows=denseBox=null;
      entries.set(item,entry);entryCount++;
      return true;
    }
    function insert(item,order){store(item,order);}
    for(let i=0;i<items.length;i++)insert(items[i],i);
    function remove(item){
      const prior=entries.get(item);if(!prior)return;
      const grid=levels.get(prior.size), i=4*prior.id;
      grid.remove(prior.id,boxes[i],boxes[i+1],boxes[i+2],boxes[i+3]);
      if(!grid.cells)levels.delete(prior.size);
      byId[prior.id]=undefined;freeIds.push(prior.id);
      denseRows=denseBox=null;
      entries.delete(item);entryCount--;return prior.order;
    }
    function update(item){
      const entry=entries.get(item), rows=denseRows, order=remove(item);
      // A valid move changes bucket membership, with the same entry and rank.
      if(order!==undefined && store(item,order,entry))denseRows=rows;
    }
    function reorder(items){
      for(let order=0;order<items.length;order++){
        const item=items[order],e=entries.get(item);
        if(!e)insert(item,order);
        else if(e.order!==order){e.order=order;denseRows=denseBox=null;}
      }
    }
    // The optional list holds every indexed item once, already in document order.
    // A pure predicate can discard hits before allocating and sorting the result.
    function query(box,ordered,keep){
      // Only switch after exact hits establish a dense view across many buckets.
      // Keep narrow queries and heavily concentrated cells on the grid.
      const limit=ordered && entryCount>=512 && ordered.length===entryCount && entries.size===entryCount &&
        box[2]-box[0]>=8*pitch && box[3]-box[1]>=8*pitch ? entryCount/4 : Infinity;
      const scan=()=>{
        const hits=[];
        if(denseRows&&!keep){
          for(const e of denseRows)if(hit(e,box))hits.push(e.item);
        }else{
          // Seed the bounded reference array only after validating every rank.
          const rows=!keep && entryCount<=DENSE_ENTRY_LIMIT ? new Array(entryCount) : null;
          let rank=-Infinity, i=0;
          for(const item of ordered){
            const e=entries.get(item);
            if(!e || !(e.order>rank))return;
            rank=+e.order;
            if(rows)rows[i++]=e;
            if(hit(e,box)&&(!keep||keep(item)))hits.push(item);
          }
          if(rows){if(i!==entryCount)return;denseRows=rows;}
        }
        if(denseRows&&!keep&&hits.length>=limit&&(!denseBox||!encloses(box,denseBox)))denseBox=[box[0],box[1],box[2],box[3]];
        return hits;
      };
      // An enclosing view still contains the previously counted dense hits.
      if(denseBox&&!keep&&limit<Infinity&&encloses(box,denseBox))return scan();
      let bucketsLeft=32, hits;
      const found=[];
      const add=keep ? id=>{const e=byId[id];if(hit(e,box)&&keep(e.item))found.push(e);}
        : id=>{const e=byId[id];if(hit(e,box))found.push(e);};
      // At overview zoom the viewport may cover millions of empty cells; the grid then tests its stored ones.
      const counted=()=>found.length>=limit && --bucketsLeft===0 && !!(hits=scan());
      for(const grid of levels.values())if(grid.query(box[0],box[1],box[2],box[3],add,counted))return hits;
      return found.sort((a,b)=>a.order-b.order).map(e=>e.item);
    }
    // Such a viewport intersects at most four cells per stored level.
    const smallQuery = box => box[2]-box[0]<=pitch && box[3]-box[1]<=pitch;
    return {query,insert,update,remove,reorder,smallQuery};
  }
  // The board's objects by id, and their order on the board, kept from pass to pass: a sub-board lists
  // its objects in document order (rule tie breaks follow it). An object keeps its rank while the list
  // keeps its order; one added at the end takes the next. When the journal cannot say that the order
  // held (an object put in the middle or taken out and put back), or two objects share an id, the
  // ranks are read from the board again.
  function boardOrder(doc) {
    let items, rank, next, exact;
    const build = () => {
      items = new Map(); rank = new Map(); next = 0;
      for (const item of doc.items) { items.set(item.id, item); rank.set(item.id, next++); }
      exact = items.size === doc.items.length;
    };
    build();
    return {
      has: id => rank.has(id), get: id => items.get(id), ranks: () => rank,
      // objects: the summary's (id -> {now, live}); kept: the journal's orderedItemChanges, or null.
      follow(objects, kept) {
        if (!exact || !kept) return build();
        for (const [id, o] of objects) if (o.now) items.set(id, o.live); else { items.delete(id); rank.delete(id); }
        for (const row of kept.append) if (!rank.has(row.id)) rank.set(row.id, next++);
        if (items.size !== doc.items.length || rank.size !== items.size) build();
      },
      pick(ids) {
        if (!exact) return doc.items.filter(i => ids.has(i.id));
        const out = [];
        for (const id of ids) { const item = items.get(id); if (item) out.push(item); }
        return out.sort((a, b) => rank.get(a.id) - rank.get(b.id));
      }
    };
  }
  // A board's objects for a check that asks for those near a box and keeps no boxes of its own: the objects by id
  // and in board order (boardOrder), and by box. boxes: id -> box, or null for one that is near nothing. They are the
  // online check's, with its index of them, or the caller's own, which gives set() the box an edit left an object
  // with (undefined: it left).
  function boardObjects(order, boxes, index = create([...boxes.keys()], id => boxes.get(id), 2)) {
    return {order, box: id => boxes.get(id), size: () => boxes.size, near: q => index.query(q),
      set(id, box) {
        index.remove(id);
        if (box === undefined) boxes.delete(id);
        else { boxes.set(id, box); index.insert(id, 0); }
      }};
  }
  return {create,overlaps,boardOrder,boardObjects};
})();
