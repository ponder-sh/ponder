import {
  type ColumnBaseConfig,
  type ColumnBuilderBaseConfig,
  type ColumnBuilderRuntimeConfig,
  entityKind,
  type MakeColumnConfig,
} from "drizzle-orm";
import {
  type AnyPgTable,
  PgColumn,
  PgColumnBuilder,
} from "drizzle-orm/pg-core";

export type PgCollation = "C" | "POSIX" | (string & {});

export interface PgHexConfig<
  TCollation extends PgCollation | undefined = PgCollation | undefined,
> {
  collation?: TCollation;
}

export type PgHexBuilderInitial<
  TName extends string,
  TCollation extends PgCollation | undefined = undefined,
> = PgHexBuilder<{
  name: TName;
  dataType: "string";
  columnType: "PgHex";
  data: `0x${string}`;
  driverParam: string;
  enumValues: undefined;
  generated: undefined;
  collation: TCollation;
}>;

export class PgHexBuilder<
  T extends ColumnBuilderBaseConfig<"string", "PgHex"> & {
    collation?: PgCollation | undefined;
  },
> extends PgColumnBuilder<
  T,
  { collation: T["collation"] },
  { collation: T["collation"] }
> {
  static override readonly [entityKind]: string = "PgHexBuilder";

  constructor(name: T["name"], config: PgHexConfig<T["collation"]>) {
    super(name, "string", "PgHex");
    this.config.collation = config.collation;
  }

  /** @internal */
  // @ts-expect-error
  override build<TTableName extends string>(
    table: AnyPgTable<{ name: TTableName }>,
  ): PgHex<MakeColumnConfig<T, TTableName>> {
    return new PgHex<MakeColumnConfig<T, TTableName>>(
      table,
      this.config as ColumnBuilderRuntimeConfig<any, any>,
    );
  }
}

export class PgHex<
  T extends ColumnBaseConfig<"string", "PgHex"> & {
    collation?: PgCollation | undefined;
  },
> extends PgColumn<
  T,
  { collation: T["collation"] },
  { collation: T["collation"] }
> {
  static override readonly [entityKind]: string = "PgHex";

  readonly collation: T["collation"] = this.config.collation;

  getSQLType(): string {
    return "text";
  }

  override mapToDriverValue(value: `0x${string}`) {
    if (value.length % 2 === 0) return value.toLowerCase() as `0x${string}`;
    return `0x0${value.slice(2)}`.toLowerCase() as `0x${string}`;
  }
}
