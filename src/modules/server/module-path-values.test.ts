import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { ensureDefaultParserContracts } from "#veryfront/extensions/parser/defaults.ts";
import { ANY, CodeValues, readJsonTexts } from "./module-path-values.ts";

async function parse(code: string): Promise<CodeValues> {
  await ensureDefaultParserContracts();
  const values = await CodeValues.parse(code);
  assert(values, code.slice(0, 100));
  return values;
}

/** Read the paths that flow into the argument of `use(…)`. */
async function readUsed(code: string): Promise<string[]> {
  const joined = code.replace("use(", `load("/_vf_modules/"+(`).replace("/*end*/", ")");
  const { completed } = (await parse(joined)).readModulePaths();
  return completed.map((address) => address.slice("/_vf_modules/".length)).sort();
}

describe("module path values", () => {
  it("follows constants, parameters and properties", async () => {
    for (
      const code of [
        `use("a/b")/*end*/`,
        `const list=["a/b"];use(list[index])/*end*/`,
        `const first="a/b",list={first};use(list[index])/*end*/`,
        `["a/b"].map(name=>use(name)/*end*/)`,
        `const list=["a/b"];list.map((name,index)=>use(name)/*end*/)`,
        `const list=["a/b"];list.filter(Boolean).map(function(name){use(name)/*end*/})`,
        `const list=["a/b"];list.map(name=>{const path=name;return use(path)/*end*/})`,
        `const list=[{src:"a/b",href:"/other"}];list.map(({src})=>use(src)/*end*/)`,
        `const list=[{src:"a/b",href:"/other"}];list.map(({src:path})=>use(path)/*end*/)`,
        `const list=[{src:"a/b",href:"/other"}];list.map(item=>use(item.src)/*end*/)`,
        `const load=path=>use(path)/*end*/;load("a/b")`,
        `const load=(id,path)=>use(path)/*end*/;load("other","a/b")`,
        `var d=Object.defineProperty;var n=(o,b)=>d(o,"name",{value:b});
         const load=n(path=>use(path)/*end*/,"load");load("a/b")`,
        `function load(path){use(path)/*end*/}load("a/b")`,
        `const load=path=>use(path)/*end*/;["a/b"].forEach(name=>load(name))`,
        `function Widget({name}){return use(name)/*end*/}jsx(Widget,{name:"a/b",href:"/other"})`,
        `function Widget(props){return use(props.name)/*end*/}jsx(Widget,{name:"a/b",href:"/x"})`,
        `function Widget({name="a/b"}){return use(name)/*end*/}`,
        `const paths={a:"a/b",b:"other"};use(paths.a)/*end*/`,
        `use(value==="other"?"a/b":other)/*end*/`,
        `const list=["a/b"];for(const name of list)use(name)/*end*/`,
        `const paths={a:"a/b"};Object.values(paths).map(name=>use(name)/*end*/)`,
        `const paths={"a/b":1};Object.keys(paths).map(name=>use(name)/*end*/)`,
        `const paths={a:"a/b"};for(const [key,name] of Object.entries(paths))use(name)/*end*/`,
        `const items=[1].map(()=>({src:"a/b",href:"/other"}));use(items[0].src)/*end*/`,
        `const load=useCallback(name=>use(name)/*end*/,[]);load("a/b")`,
        `const [name]=useState("a/b");use(name)/*end*/`,
        `const pick=()=>{if(value)return "a/b";return other};use(pick())/*end*/`,
        `const map=new Map([["a","a/b"]]);use(map.get(name))/*end*/`,
        `use([other,"a/b"].slice(1)[0])/*end*/`,
        `use(["a/b"].flatMap(name=>name)[0])/*end*/`,
        `use(["a/b"].flatMap(name=>[other,name])[1])/*end*/`,
        `use([other].concat("a/b")[1])/*end*/`,
        `use(Object.values({x:"a/b"})[0])/*end*/`,
        `const add=(dir,name)=>dir+"/"+name;read(add("x","y"));use(add("a","b"))/*end*/`,
        `const add=name=>"a/"+name;const list=["b"].map(name=>add(name));use(list[index])/*end*/`,
        `const load=(dir="a",name="b")=>use(dir+"/"+name)/*end*/;load(value,other)`,
        `const map=new Map([["x","a/b"]]);map.forEach(name=>use(name)/*end*/)`,
        `const map=new Map([["a/b",["other"]]]);[...map].map(([name])=>use(name)/*end*/)`,
        `list?.map(name=>use(name)/*end*/);const list=["a/b"]`,
        `const [name,setName]=useState(null);use(name)/*end*/;setName("a/b")`,
        `const [name,setName]=React.useState();use(name)/*end*/;setName(()=>"a/b")`,
        `function Widget({href,...rest}){return use(rest.name)/*end*/}
         jsx(Widget,{name:"a/b",href:"/other"})`,
      ]
    ) {
      assertEquals(await readUsed(code), ["a/b"], code);
    }
    // A `break` skips the last `return`.
    const code =
      `const pick=()=>{switch(value){case 0:break;default:return "a"}};use(pick()??"b")/*end*/`;
    assertEquals(await readUsed(code), ["a", "b"]);
    // A value that needs itself does not hide the others.
    const own = `const read=()=>{var dir=dir+"a";return dir};const name="a/b";use(name)/*end*/`;
    assertEquals(await readUsed(own), ["a/b"]);
  });

  it("leaves out strings that do not flow into the value", async () => {
    for (
      const code of [
        `const list=["other"];use(name)/*end*/`,
        `const name="other";const load=name=>use(name)/*end*/`,
        `links.map(name=>show(name));const links=["other"];names.map(name=>use(name)/*end*/)`,
        `const load=(id,path)=>use(path)/*end*/;load("other")`,
        `const load=path=>use(path)/*end*/;item.load("other")`,
        `use(read("other"))/*end*/`,
        `use(item.path)/*end*/;const path="other"`,
        `const file="other";const text=await read(file);use(text.trim())/*end*/`,
        `const files={a:"other"};const value=await import(files[key]);use(value.name)/*end*/`,
        `const other="other";const names={other:null};use(names[key])/*end*/`,
        `const show=()=>{const path="other";return path};const load=path=>use(path)/*end*/`,
        `use(value.get?.("other"))/*end*/`,
        `use(tag\`other\`)/*end*/`,
        `const code="const path='other'";use(path)/*end*/`,
        `const add=(dir,name)=>dir+"/"+name;use(add(globalThis.a,"b"))/*end*/;add("x","other")`,
        `use(list[index].dir+"/"+list[index].name)/*end*/;
         const list=[{dir:"a",name:"other"},{dir:"other",name:"b"}]`,
        `const cache={file:"other",get(key){return names[key]}};use(cache.get(name))/*end*/`,
        `const load=run(path=>use(path)/*end*/,"job");load("other")`,
        `function Widget({name}){return use(name)/*end*/}const doc={createElement};
         doc.createElement(Widget,{name:"other"})`,
        `const {id,...rest}={id:"other"};use(rest[key])/*end*/`,
        `const {id,...rest}={id:"other"};use(rest.id)/*end*/`,
        `const [id,...rest]=["other"];use(rest[0])/*end*/`,
        `use(["other"].slice(1).length)/*end*/`,
        `use([...["other"]].length)/*end*/`,
        `const [name,setName]=useState();use(name)/*end*/;store.setName("other")`,
      ]
    ) {
      assertEquals(await readUsed(code), [], code);
    }
  });

  it("joins only parts that belong together", async () => {
    const rows = `[{dir:"a",name:"b"},{dir:"c",name:"d"}]`;
    const widget = `const Widget=({dir,name})=>use(dir+"/"+name)/*end*/;`;
    for (
      const code of [
        `const load=(dir,name)=>use(dir+"/"+name)/*end*/;load("a","b");load("c","d")`,
        `${widget}jsx(Widget,{dir:"a",name:"b"});jsx(Widget,{dir:"c",name:"d"})`,
        `${widget}${rows}.map(row=>jsx(Widget,{dir:row.dir,name:row.name}))`,
        `${rows}.map(row=>use(row.dir+"/"+row.name)/*end*/)`,
        `const rows=${rows};rows.filter(Boolean).forEach(({dir,name})=>use(dir+"/"+name)/*end*/)`,
        `const rows=${rows};const paths=rows.map(row=>row.dir+"/"+row.name);use(paths[key])/*end*/`,
        `const List=({rows})=>rows.map(row=>use(row.dir+"/"+row.name)/*end*/);
         jsx(List,{rows:${rows}})`,
        `const rows=${rows};const row=()=>{const tab=rows[index];use(tab.dir+"/"+tab.name)/*end*/}`,
        `const rows=${rows};const show=index=>use(rows[index].dir+"/"+rows[index].name)/*end*/`,
        `const rows=${rows};const show=key=>{const {dir,name}=rows[key];use(dir+"/"+name)/*end*/}`,
        `const tabs={x:{dir:"a",name:"b"},y:{dir:"c",name:"d"}};
         const show=key=>{const tab=tabs[key]??tabs.x;use(tab.dir+"/"+tab.name)/*end*/}`,
        `${widget}const rows=${rows};const show=index=>jsx(Widget,{...rows[index]})`,
        `const Panel=({tab})=>use(tab.dir+"/"+tab.name)/*end*/;const rows=${rows};
         const show=index=>{const tab=rows[index];return jsx(Panel,{tab})}`,
        `[{dir:"a",names:["b"]},{dir:"c",names:["d"]}].map(({dir,names})=>
         names.map(name=>use(dir+"/"+name)/*end*/))`,
        `[{dir:"a",name:"b"},{dir:"x"},{name:"y"},{dir:"c",name:"d"}].map(row=>
         row.name&&use(row.dir+"/"+row.name)/*end*/)`,
        `const rows=${rows};const names={x:"b",y:"d"};
         const show=(row,name)=>use(row.dir+"/"+name)/*end*/;
         show(rows[0],names.x);show(rows[1],names.y);show({dir:"x"},names[key])`,
        `${widget}const base={dir:"x",name:"y"};
         jsx(Widget,{...base,...{dir:"a",name:"b"}});jsx(Widget,{...base,dir:"c",name:"d"})`,
        `const load=(row)=>{const script=document.createElement("script");
         script.name=row.id;use(row.dir+"/"+row.name)/*end*/};
         [{dir:"a",name:"b"},{dir:"c",name:"d"}].map(row=>load(row))`,
        `const rows=[{dir:"a",name:"b"},{dir:"c",name:"d"}];
         const [index,setIndex]=useState(0);jsx(Tabs,{onChange:setIndex});
         use(rows[index].dir+"/"+rows[index].name)/*end*/`,
        `const first=[{dir:"a",name:"b"}],second=[{dir:"c",name:"d"}];
         [...first,...second].map(row=>use(row.dir+"/"+row.name)/*end*/)`,
        `const first=[{dir:"a",name:"b"}],second=[{dir:"c",name:"d"}];
         first.concat(second).map(row=>use(row.dir+"/"+row.name)/*end*/)`,
        `const show=index=>{const tab=rows[index]||{dir:"c",name:"d"};
         use(tab.dir+"/"+tab.name)/*end*/};const rows=[{dir:"a",name:"b"}]`,
        `const rows=${rows};const show=(row,load)=>load(row);
         rows.map(row=>{const start=()=>use(row.dir+"/"+row.name)/*end*/;return start})`,
      ]
    ) {
      assertEquals(await readUsed(code), ["a/b", "c/d"], code);
    }
  });

  it("uses a default only for a value that can be missing", async () => {
    const show = `const show=(name="b",dir="a")=>use(dir+"/"+name)/*end*/;`;
    const widget = `const Widget=({name,dir="a"})=>use(dir+"/"+name)/*end*/;`;
    for (
      const [code, expected] of [
        [`${show}show("d","c")`, ["c/d"]],
        [`${show}show()`, ["a/b"]],
        [`${show}show("d","c");show()`, ["a/b", "c/d"]],
        [`${show}show("d",void 0)`, ["a/d"]],
        [`${widget}jsx(Widget,{name:"d",dir:"c"});jsx(Widget,{name:"b"})`, ["a/b", "c/d"]],
        [`${widget}jsx(Widget,{...props,name:"d",dir:"c"})`, ["c/d"]],
        [`${widget}[{name:"d",dir:"c"},{name:"b"}].map(Widget)`, ["a/b", "c/d"]],
        [`const show=(path="a/b")=>use(path)/*end*/;show("c/d")`, ["c/d"]],
        [`const show=({path}={path:"a/b"})=>use(path)/*end*/;show()`, ["a/b"]],
        [`const show=path=>use(path||"a/b")/*end*/;show("c/d")`, ["c/d"]],
        [`const show=path=>use(path??"a/b")/*end*/;show(null)`, ["a/b"]],
        [`const paths={c:"c/d"};use(paths[key]||"a/b")/*end*/`, ["a/b", "c/d"]],
        [`const paths={c:"c/d"};use(paths.b??"a/b")/*end*/`, ["a/b"]],
        [`const map=new Map([["c","c/d"]]);use(map.get(key)??"a/b")/*end*/`, ["a/b", "c/d"]],
        [`use(["c/d"].find(isUsed)??"a/b")/*end*/`, ["a/b", "c/d"]],
        [`const pick=()=>{if(old)return "c/d"};use(pick()||"a/b")/*end*/`, ["a/b", "c/d"]],
        [`const pick=()=>{if(!old)return;return "c/d"};use(pick()||"a/b")/*end*/`, [
          "a/b",
          "c/d",
        ]],
        [`const [path,set]=useState(null);use(path||"a/b")/*end*/;set("c/d")`, ["a/b", "c/d"]],
        [`use((old&&"c/d")||"a/b")/*end*/`, ["a/b", "c/d"]],
        [`use((old?"":"c/d")||"a/b")/*end*/`, ["a/b", "c/d"]],
      ] as const
    ) {
      assertEquals(await readUsed(code), [...expected], code);
    }
  });

  it("reads the entry and the text that a call asks for", async () => {
    const names = `const names={x:"b",y:"d"};`;
    const widget = `const Widget=({dir,kind})=>use(dir+"/"+names[kind])/*end*/;`;
    for (
      const [code, expected] of [
        [
          `${names}${widget}jsx(Widget,{dir:"a",kind:"x"});jsx(Widget,{dir:"c",kind:"y"})`,
          ["a/b", "c/d"],
        ],
        [`use("A/B".toLowerCase())/*end*/`, ["a/b"]],
        [`use("".padEnd(1,"a"))/*end*/`, ["a"]],
        [`use("a".padEnd(1e9,"a"))/*end*/`, []],
        [`use("a".replace("a",name))/*end*/`, []],
        [`use("a".normalize("other"))/*end*/`, []],
      ] as const
    ) {
      assertEquals(await readUsed(code), [...expected], code);
    }
  });

  it("keeps picked rows apart", async () => {
    const rows = `const rows=[{dir:"a",name:"b"},{dir:"c",name:"d"}];`;
    for (
      const code of [
        `${rows}const show=(x,y)=>use(rows[x].dir+"/"+rows[y].name)/*end*/`,
        `${rows}const show=(x,y)=>{const p=rows[x],q=rows[y];use(p.dir+"/"+q.name)/*end*/}`,
        `const dirs=["a","c"],names=["b","d"];
         dirs.map((dir,index)=>use(dir+"/"+names[index])/*end*/)`,
        ...[
          `const row={dir:"a"};if(old)row.dir="c"`,
          `const row={dir:"a"};Object.assign(row,query)`,
          `const row={dir:"a"};const other=row;other[key]="c"`,
          `const row={dir:"a"};const put=(to,key,value)=>{to[key]=value};put(row,"dir","c")`,
          `const base={dir:"a"};const row={...base,get dir(){return query.dir}}`,
          `const row={dir:"a"};[row.dir]=query.list`,
          `let dir;if(old)dir="a";const row={dir:dir??"c"}`,
          `let dir="a";dir+=query.dir;const row={dir}`,
          `let dir="a";for(dir of query.list)load();const row={dir}`,
          `const list=["a"];list.unshift("c");const row={dir:list[0]}`,
          `const map=new Map([["dir","a"]]);map.set("dir",query.dir);const row={dir:map.get("dir")}`,
          `const ref=useRef("a");ref.current=query.dir;const row={dir:ref.current}`,
          `const [dir,setDir]=useState("a");jsx(Tabs,{onChange:setDir});const row={dir}`,
          `const ref=useRef("a");const put=(at)=>{at.current=query.dir};put(ref);
           const row={dir:ref.current}`,
          `const list=["a","c"];list.reverse();const row={dir:list[0]}`,
          `const list=["a","c"];list.shift();const row={dir:list[0]}`,
          `const row={dir:"a"};const other={dir:"c"};(old?row:other)[key]=query.dir`,
          `const row={dir:"a"};[row].forEach(item=>{item[key]=query.dir})`,
          `const row={dir:"a"};const get=()=>row;get()[key]=query.dir`,
          `const row={dir:"a"};const put=({to})=>{to[key]=query.dir};put({to:row})`,
          `const row={dir:"a"};const Put=(props)=>{props.to[key]=query.dir};jsx(Put,{to:row})`,
        ].map((code) => `${code};use(row.dir+"/"+(old?"b":"d"))/*end*/`),
        `const show=({dir="a",name})=>use(dir+"/"+(name??(old?null:"d")))/*end*/`,
        `const names=[1,2].map(part=>"a/"+(part+1));use(names[key])/*end*/`,
        `const show=(part)=>use(part+1+"/b")/*end*/;show(1);show(2)`,
        `const show=({query})=>{const dir=old?"a":query.dir,name=old?query.name:"b";
         use(dir+"/"+name)/*end*/}`,
        `const [row,setRow]=useState({dir:"a",name:query.name});
         setRow({dir:query.dir,name:"b"});use(row.dir+"/"+row.name)/*end*/`,
        `const show=()=>{const dir=old?"a":query.dir,name=old?query.name:"b";
         use(dir+"/"+name)/*end*/}`,
        `const lists={a:["x","y"],b:["v","w"]};
         const show=(x,y)=>use(lists.a[x]+"/"+lists.b[y])/*end*/`,
      ]
    ) {
      assertEquals(await readUsed(code), [], code);
    }
  });

  it("allows choices that do not change the file", async () => {
    const list = `const list=["a","b"];`;
    for (
      const code of [
        `const host=dev?"http://localhost":"";list.map(n=>load(host+"/_vf_modules/"+n+".js"))`,
        `list.map(n=>load(\`${"${base||''}"}/_vf_modules/${"${n}"}.js\`))`,
        `list.map(n=>load("/_vf_modules/"+n+".js?v="+(old?"1":"2")))`,
        `list.map(n=>load("/_vf_modules/"+n+(old?".js":".mjs")))`,
      ]
    ) {
      const { completed } = (await parse(list + code)).readModulePaths();
      const files = completed.map((address) =>
        address.replace(/^.*_vf_modules\//, "").replace(/\..*$/, "")
      );
      assertEquals([...new Set(files)].sort(), ["a", "b"], code);
    }
  });

  it("keeps a list that is sorted in a copy", async () => {
    const code = `const rows=[{dir:"a",name:"b"},{dir:"c",name:"d"}];
      Object.values(rows).sort();rows.filter(isShown).reverse();
      const show=(key)=>{const row=rows[key];use(row.dir+"/"+row.name)/*end*/}`;
    assertEquals(await readUsed(code), ["a/b", "c/d"]);
  });

  it("ends for values that use themselves", async () => {
    assertEquals(await readUsed(`let a=b;let b=[a,"a/b"];use(a[key])/*end*/`), ["a/b"]);
    assertEquals(await readUsed(`const load=path=>use(path)/*end*/;load(path=>load(path))`), []);
  });

  it("reads the scripts of a file and their imported parts", async () => {
    const jsx = `import{jsx,jsxs}from"react/jsx-runtime";import{text,other}from"./text";`;
    const source = { specifier: "./text", path: ["text"] };
    for (
      const [code, scripts, textSources] of [
        [`const a="run()";jsx("script",{children:a})`, ["run()"], []],
        [`jsx("script",{type:"module",children:text})`, [], [source]],
        [`jsxs("script",{children:[text]})`, [], [source]],
        [`jsx("script",{dangerouslySetInnerHTML:{__html:text}})`, [], [source]],
        [`const a=document.createElement("script");a.textContent=text`, [], [source]],
        [`export const metadata={scripts:[{content:text}]}`, [], [source]],
        [`export function generateMetadata(){return {scripts:[{content:text}]}}`, [], []],
        [`jsx("script",{type:"application/ld+json",children:text})`, [], []],
        [`jsx("pre",{children:text,title:other})`, [], []],
        [`jsx("script",{src:other,id:text})`, [], []],
      ] as const
    ) {
      const found = (await parse(jsx + code)).readModulePaths();
      const texts = found.scripts.map((script) => script.replace(/<[^>]*>/g, ""));
      assertEquals([texts, found.textSources.filter(({ path }) => path.length === 1)], [[
        ...scripts,
      ], [...textSources]], code);
    }
  });

  it("reads only the part of an export that is used", async () => {
    const values = await parse(`
      import { a } from "./a"; export * from "./all"; export { b as c } from "./b";
      export const text = "text"; const site = { id: "id", help: "help" }; export default site;
      export const joined = "x" + a;`);
    const read = (...path: string[]) => {
      const { texts, sources } = values.readExport(path);
      return [[...texts], sources];
    };
    assertEquals(read("text"), [["text"], []]);
    assertEquals(read("default", "id"), [["id"], []]);
    assertEquals(read("joined"), [["x\0"], [{ specifier: "./a", path: ["a"] }]]);
    assertEquals(read("c"), [[], [
      { specifier: "./b", path: ["b"] },
      { specifier: "./all", path: ["c"] },
    ]]);
    const json = JSON.stringify({ id: "id", posts: [{ content: "help" }] });
    assertEquals(readJsonTexts(json, ["default", "id"]), ["id"]);
    assertEquals(readJsonTexts(json, ["posts", ANY, "content"]), ["help"]);
    assertEquals(readJsonTexts("{", ["id"]), []);
  });

  it("ends a long list of passed addresses", async () => {
    const names = Array.from({ length: 200 }, (_, index) => `"n${index}"`);
    const calls = Array.from({ length: 100 }, (_, index) => `go("lib/d${index}",names[id]);`);
    const values = await parse(`const names=[${names}],id=globalThis.id;
      const go=(dir,name)=>load(\`/_vf_modules/\${dir}/\${name}.js\`);${calls.join("")}`);
    const { passed } = values.readModulePaths();
    assert(passed.length > 9_000 && passed.length <= 10_001, `${passed.length}`);
  });

  it("reads large files quickly", async () => {
    const nested = "a.map(n=>".repeat(200) + "use(n)/*end*/" + ")".repeat(200);
    const chain = Array.from({ length: 4_000 }, (_, index) => `x${index}=x${index + 1}`).join();
    const names = Array.from({ length: 4_000 }, (_, index) => `"p${index}"`);
    const many = `const n=[${names}];use(n)/*end*/`;
    const keys = Array.from({ length: 4_000 }, (_, index) => `k${index}`);
    const entries = keys.map((key) => `${key}:"${key}"`);
    const object = `const n={${entries}};use(n.k1)/*end*/;` +
      keys.map((key) => `load("/_vf_modules/"+n.${key})`).join(";");
    const calls = "load(a,b);".repeat(20);
    const recursive = `const load=(a,b)=>{${calls}use(a+"/"+b)/*end*/};` +
      keys.slice(0, 100).map((key) => `load("${key}","${key}x")`).join(";");
    const rows = keys.map((key) => `{a:"${key}",b:"x${key}"}`);
    const picked = `const rows=[${rows}];` +
      `const show=(i,j)=>use(rows[i].a+rows[j].a+"/"+rows[i].b+rows[j].b)/*end*/`;
    const texts = keys.slice(0, 1_000).map((key) => `"${key}"`);
    const mutual = `const list=[${texts}];` +
      keys.slice(0, 14).map((key, index) =>
        `const ${key}=(a,b)=>{${
          keys.slice(0, 14).map((_, to) => `if(b.${key})return k${(index + to) % 14}(a,b.x${to});`)
            .join("")
        }return a}`
      ).join(";") + `;use(k0(list[i],i))/*end*/`;
    const list = Array.from({ length: 1_000 }, (_, index) => `"p${index}"`);
    const addresses = Array.from({ length: 4_000 }, (_, index) => `"/_vf_modules/${index}/"+n[i]`);
    const product = `const n=[${list}],all=[${addresses}];use(n[i])/*end*/`;
    for (
      const code of [
        product,
        object,
        recursive,
        picked,
        mutual,
        nested,
        `const ${chain};use(x0)/*end*/`,
        many,
        `use(a${".b".repeat(20_000)})/*end*/`,
        `import{q}from"./q";use(\`${"${q}".repeat(20_000)}\`)/*end*/`,
        `use("${"(".repeat(4_000)}")/*end*/`,
      ]
    ) {
      const start = performance.now();
      await readUsed(code);
      assert(performance.now() - start < 5_000, code.slice(0, 40));
    }
  });

  it("reads a variable once for all its uses", async () => {
    const values = "if(k)d=['x'][0];".repeat(4_000);
    const time = async (name: string) => {
      const uses = Array.from(
        { length: 4_000 },
        (_, index) => `load("/_vf_modules/"+${name}+"/${index}");`,
      );
      const code = `let d=["x"][0],one=["x"][0];${values}${uses.join("")}use(${name})/*end*/`;
      const start = performance.now();
      await readUsed(code);
      return performance.now() - start;
    };
    await time("one");
    const one = await time("one");
    const many = await time("d");
    assert(many < 5 * one + 500, `${many} ms, ${one} ms for one value`);
  });
});
