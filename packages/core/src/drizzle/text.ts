import {
  type ColumnBaseConfig,
  type ColumnBuilderBaseConfig,
  type ColumnBuilderRuntimeConfig,
  entityKind,
  getTableName,
  type MakeColumnConfig,
} from "drizzle-orm";
import {
  type AnyPgTable,
  type PgTextConfig as DrizzlePgTextConfig,
  PgColumn,
  PgColumnBuilder,
} from "drizzle-orm/pg-core";
import type { PgCollation } from "./hex.js";

export interface PgTextConfig<
  TEnum extends readonly string[] | string[] | undefined =
    | readonly string[]
    | string[]
    | undefined,
  TCollation extends PgCollation | undefined = PgCollation | undefined,
> extends DrizzlePgTextConfig<TEnum> {
  collation?: TCollation;
}

export type PgTextBuilderInitial<
  TName extends string,
  TEnum extends [string, ...string[]],
  TCollation extends PgCollation | undefined = undefined,
> = PgTextBuilder<{
  name: TName;
  dataType: "string";
  columnType: "PgText";
  data: TEnum[number];
  enumValues: TEnum;
  driverParam: string;
  collation: TCollation;
}>;

export class PgTextBuilder<
  T extends ColumnBuilderBaseConfig<"string", "PgText"> & {
    collation?: PgCollation | undefined;
  },
> extends PgColumnBuilder<
  T,
  { enumValues: T["enumValues"]; collation: T["collation"] },
  { collation: T["collation"] }
> {
  static override readonly [entityKind]: string = "PgTextBuilder";

  constructor(
    name: T["name"],
    config: PgTextConfig<T["enumValues"], T["collation"]>,
  ) {
    super(name, "string", "PgText");
    this.config.enumValues = config.enum;
    this.config.collation = config.collation;
  }

  /** @internal */
  // @ts-expect-error
  override build<TTableName extends string>(
    table: AnyPgTable<{ name: TTableName }>,
  ): PgText<MakeColumnConfig<T, TTableName>> {
    return new PgText<MakeColumnConfig<T, TTableName>>(
      table,
      this.config as ColumnBuilderRuntimeConfig<any, any>,
    );
  }
}

export class PgText<
  T extends ColumnBaseConfig<"string", "PgText"> & {
    collation?: PgCollation | undefined;
  },
> extends PgColumn<
  T,
  { enumValues: T["enumValues"]; collation: T["collation"] },
  { collation: T["collation"] }
> {
  static override readonly [entityKind]: string = "PgText";

  override readonly enumValues = this.config.enumValues;

  readonly collation: T["collation"] = this.config.collation;

  getSQLType(): string {
    return "text";
  }

  override mapToDriverValue(value: string) {
    // Note: swallow errors because drizzle will throw a more specific error if the value is invalid
    try {
      if (value.match(/\0/g)) {
        globalThis.PONDER_COMMON?.logger.warn({
          msg: `Detected and removed null byte characters. Postgres "text" columns do not support null byte characters. Please consider handling this case in your indexing logic.`,
          value,
          table: getTableName(this.table),
          column: this.name,
        });

        return value.replace(/\0/g, "");
      }
    } catch {}
    return value;
  }
}
