import { parseAbiParameter } from "viem";
import { expect, test } from "vitest";
import {
  getBytesConsumedByParam,
  getNestedParamOffset,
  type TupleAbiParameter,
} from "./offset.js";

test("getBytesConsumedByParam returns 32 for static primitive types", () => {
  expect(getBytesConsumedByParam({ type: "uint" })).toBe(32);
  expect(getBytesConsumedByParam({ type: "uint256" })).toBe(32);
  expect(getBytesConsumedByParam({ type: "address" })).toBe(32);
});

test("getBytesConsumedByParam returns 32 for dynamic array types", () => {
  expect(getBytesConsumedByParam({ type: "int256[]" })).toBe(32);
  expect(getBytesConsumedByParam({ type: "address[]" })).toBe(32);
  expect(getBytesConsumedByParam({ type: "bytes[][4]" })).toBe(32);
});

test("getBytesConsumedByParam returns 32 for array type containing nested dynamic type", () => {
  expect(getBytesConsumedByParam({ type: "bytes[][4]" })).toBe(32);
});

test("getBytesConsumedByParam returns 32 for tuple type containing nested dynamic type", () => {
  expect(
    getBytesConsumedByParam({
      components: [
        { name: "x", type: "uint256[]" },
        { name: "y", type: "bool" },
        { name: "z", type: "address" },
      ],
      name: "fooOut",
      type: "tuple",
    }),
  ).toBe(32);
});

test("getBytesConsumedByParam returns expanded byte amount for static array type", () => {
  expect(getBytesConsumedByParam({ type: "int256[3]" })).toBe(32 * 3);
});

test("getBytesConsumedByParam returns expanded byte amount for static tuple type", () => {
  expect(
    getBytesConsumedByParam({
      components: [
        { name: "x", type: "uint256" },
        { name: "y", type: "bool" },
        { name: "z", type: "address" },
      ],
      name: "fooOut",
      type: "tuple",
    }),
  ).toBe(32 * 3);
});

test("getNestedParamOffset", () => {
  // fully static tuple
  let signature = [
    "struct Foo_a { address bar; bool v; int z; address y }",
    "Foo_a indexed foo",
  ];
  expect(
    getNestedParamOffset(
      parseAbiParameter(signature) as TupleAbiParameter,
      "y".split("."),
    ),
  ).toEqual(32 * 3);

  // fully static nested tuple
  signature = [
    "struct Bar_a { address x; address y; address z }",
    "struct Foo_b { address a; bool b; int c; Bar_a d; address e }",
    "Foo_b indexed foo",
  ];

  expect(
    getNestedParamOffset(
      parseAbiParameter(signature) as TupleAbiParameter,
      "d.y".split("."),
    ),
  ).toEqual(32 * 4);

  // dynamic nested tuple with dynamic parameter after
  signature = [
    "struct Bar_b { address x; address y; address z }",
    "struct Foo_c { address a; bool b; int c; Bar_b d; string e }",
    "Foo_c indexed foo",
  ];

  expect(
    getNestedParamOffset(
      parseAbiParameter(signature) as TupleAbiParameter,
      "d.y".split("."),
    ),
  ).toEqual(32 * 4);

  // dynamic nested tuple with dynamic parameter before
  signature = [
    "struct Bar_c { address x; address y; address z }",
    "struct Foo_d { string a; Bar_c b; int c; Bar_c d; address e }",
    "Foo_d indexed foo",
  ];

  expect(
    getNestedParamOffset(
      parseAbiParameter(signature) as TupleAbiParameter,
      "d.y".split("."),
    ),
  ).toEqual(32 * 6);
});

test("getNestedParamOffset handles nested dynamic tuple", () => {
  // nested tuple is encoded in the tail, after the 3 head slots of Foo_e
  const signature = [
    "struct Bar_d { string x; address y }",
    "struct Foo_e { address a; Bar_d b; address c }",
    "Foo_e indexed foo",
  ];

  expect(
    getNestedParamOffset(
      parseAbiParameter(signature) as TupleAbiParameter,
      "b.y".split("."),
    ),
  ).toEqual(32 * 3 + 32);
});

test("getNestedParamOffset throws for nested dynamic tuple after dynamic parameter", () => {
  const signature = [
    "struct Bar_e { string x; address y }",
    "struct Foo_f { string a; Bar_e b }",
    "Foo_f indexed foo",
  ];

  expect(() =>
    getNestedParamOffset(
      parseAbiParameter(signature) as TupleAbiParameter,
      "b.y".split("."),
    ),
  ).toThrowError(
    "Factory event parameter 'foo.b.y' is not supported. Its location in the event data depends on the length of a preceding dynamic parameter.",
  );
});

test("getNestedParamOffset includes full parameter path in error for deeply nested dynamic tuple", () => {
  const signature = [
    "struct Baz_a { string x; address y }",
    "struct Bar_f { string a; Baz_a c }",
    "struct Foo_g { address owner; Bar_f b }",
    "Foo_g indexed foo",
  ];

  expect(() =>
    getNestedParamOffset(
      parseAbiParameter(signature) as TupleAbiParameter,
      "b.c.y".split("."),
    ),
  ).toThrowError(
    "Factory event parameter 'foo.b.c.y' is not supported. Its location in the event data depends on the length of a preceding dynamic parameter.",
  );
});
