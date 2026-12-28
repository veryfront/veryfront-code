import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { createPathReader } from "./module-path-values.ts";

/** Read the paths that flow into the argument of `use(…)`. */
function readUsed(code: string): string[] {
  const start = code.indexOf("use(") + "use(".length;
  return [...createPathReader(code)([start, code.indexOf(")/*end*/", start)])].sort();
}

describe("module path values", () => {
  it("follows constants, parameters and properties", () => {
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
        `const load=__name(path=>use(path)/*end*/,"load");load("a/b")`,
        `function load(path){use(path)/*end*/}load("a/b")`,
        `const load=path=>use(path)/*end*/;["a/b"].forEach(name=>load(name))`,
        `function Widget({name}){return use(name)/*end*/}jsx(Widget,{name:"a/b",href:"/other"})`,
        `function Widget(props){return use(props.name)/*end*/}jsx(Widget,{name:"a/b",href:"/x"})`,
        `function Widget({name="a/b"}){return use(name)/*end*/}`,
        `const paths={a:"a/b",b:"other"};use(paths.a)/*end*/`,
        `use(value==="other"?"a/b":"")/*end*/`,
        `const map=new Map([["a","a/b"]]);use(map.get(name))/*end*/`,
      ]
    ) {
      assertEquals(readUsed(code).filter((path) => path !== "a"), ["a/b"], code);
    }
  });

  it("leaves out strings that do not flow into the value", () => {
    for (
      const code of [
        `const list=["other"];use(name)/*end*/`,
        `const name="other";const load=name=>use(name)/*end*/`,
        `links.map(name=>show(name));const links=["other"];names.map(name=>use(name)/*end*/)`,
        `const load=(id,path)=>use(path)/*end*/;load("other")`,
        `const load=path=>use(path)/*end*/;item.load("other")`,
        `use(read("other"))/*end*/`,
        `use(item.path)/*end*/;const path="other"`,
        `const text="see other/file for more";use(text)/*end*/`,
      ]
    ) {
      assertEquals(readUsed(code), [], code);
    }
  });

  it("ends for values that use themselves", () => {
    assertEquals(readUsed(`let a=b;let b=[a,"a/b"];use(a)/*end*/`), ["a/b"]);
    assertEquals(readUsed(`const load=path=>use(path)/*end*/;load(path=>load(path))`), []);
  });

  it("reads large files quickly", () => {
    const nested = "a.map(n=>".repeat(4_000) + "use(n)/*end*/" + ")".repeat(4_000);
    const chain = Array.from({ length: 4_000 }, (_, index) => `x${index}=x${index + 1}`).join();
    const many = `const n=[${
      Array.from({ length: 4_000 }, (_, index) => `"p${index}"`)
    }];use(n)/*end*/`;
    for (
      const code of [
        nested,
        `const ${chain};use(x0)/*end*/`,
        many,
        `use("${"(".repeat(4_000)}")/*end*/`,
      ]
    ) {
      const start = performance.now();
      readUsed(code);
      assert(performance.now() - start < 2_000, code.slice(0, 40));
    }
  });
});
