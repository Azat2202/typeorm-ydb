import { TypeORMError } from "../../error/TypeORMError"
import type { TableColumn } from "../../schema-builder/table/TableColumn"
import type { TableIndex } from "../../schema-builder/table/TableIndex"
import type { Table } from "../../schema-builder/table/Table"
import type { YdbDriver } from "./YdbDriver"

/**
 * Parse only literal syntax, never evaluate arbitrary SQL or JavaScript.
 *
 * @param sql
 */
export function ydbDefaultValue(sql: string): unknown {
    const text = sql.trim()
    if (/^null$/i.test(text)) return null
    if (/^(true|false)$/i.test(text)) return text.toLowerCase() === "true"
    if (/^[+-]?\d+(?:[uUlL]*)$/.test(text))
        return BigInt(text.replace(/[uUlL]+$/, ""))
    if (/^[+-]?(?:\d+\.\d*|\d*\.\d+|\d+)(?:[eE][+-]?\d+)?[fF]?$/.test(text)) {
        const value = Number(text.replace(/[fF]$/, ""))
        if (Number.isFinite(value)) return value
    }
    const quoted = /^(?:'((?:\\.|[^'\\])*)'|"((?:\\.|[^"\\])*)")([uj]?)$/s.exec(
        text,
    )
    if (quoted) {
        const content = quoted[1] ?? quoted[2]
        // Consume escapes individually: an escaped backslash followed by 'q'
        // is valid, an unescaped \q is not.
        const value = content.replaceAll(
            /\\(x[0-9a-fA-F]{2}|.)/gs,
            (_, escape: string) => {
                if (escape.startsWith("x"))
                    return String.fromCharCode(parseInt(escape.slice(1), 16))
                const mapped = (
                    {
                        n: "\n",
                        r: "\r",
                        t: "\t",
                        b: "\b",
                        f: "\f",
                        "0": "\0",
                        "\\": "\\",
                        "'": "'",
                        '"': '"',
                    } as Record<string, string>
                )[escape]
                if (mapped === undefined)
                    throw new TypeORMError(
                        `YDB: unsupported DEFAULT escape in ${text}`,
                    )
                return mapped
            },
        )
        return quoted[3] === "j" ? JSON.parse(value) : value
    }
    const interval = /^CAST\(\s*([+-]?\d+)l\s+AS\s+Interval(?:64)?\s*\)$/i.exec(
        text,
    )
    if (interval) return BigInt(interval[1])
    const constructor =
        /^(Decimal|Date|Datetime|Timestamp|Date32|Datetime64|Timestamp64|Interval|Interval64|Uuid|Json|JsonDocument|Utf8|String|Int8|Int16|Int32|Int64|Uint8|Uint16|Uint32|Uint64|Float|Double)\s*\(\s*((?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'))(?:\s*,\s*(\d+)\s*,\s*(\d+))?\s*\)$/i.exec(
            text,
        )
    if (
        constructor &&
        (constructor[1].toLowerCase() === "decimal") ===
            (constructor[3] !== undefined)
    ) {
        const value = ydbDefaultValue(constructor[2])
        if (/^Interval(?:64)?$/i.test(constructor[1])) {
            const duration =
                /^(-)?P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)(?:\.(\d{1,6}))?S)?)?$/.exec(
                    String(value),
                )
            if (!duration)
                throw new TypeORMError(
                    "YDB: unsupported interval DEFAULT literal",
                )
            const micros =
                (((BigInt(duration[2] ?? 0) * 24n + BigInt(duration[3] ?? 0)) *
                    60n +
                    BigInt(duration[4] ?? 0)) *
                    60n +
                    BigInt(duration[5] ?? 0)) *
                    1000000n +
                BigInt((duration[6] ?? "").padEnd(6, "0"))
            return duration[1] ? -micros : micros
        }
        return value
    }
    throw new TypeORMError(`YDB: DEFAULT must be a literal, received ${text}`)
}

/**
 *
 * @param value
 */
export function quoteYdbString(value: string): string {
    return JSON.stringify(value).replaceAll(
        /\\u([0-9a-fA-F]{4})/g,
        (full, code: string) =>
            parseInt(code, 16) < 256 ? `\\x${code.slice(2)}` : full,
    )
}

/**
 *
 * @param value
 */
export function quoteYdbBytes(value: Uint8Array): string {
    return (
        '"' +
        Array.from(
            value,
            (byte) => `\\x${byte.toString(16).padStart(2, "0")}`,
        ).join("") +
        '"'
    )
}

/**
 * Render a literal decoded from the wire, or a validated metadata default.
 *
 * @param value
 * @param column
 */
export function ydbDefaultSql(
    value: any,
    column: Pick<TableColumn, "type" | "precision" | "scale">,
): string {
    const { type } = column
    if (value === null) return "NULL"
    if (type === "Decimal")
        return `Decimal(${quoteYdbString(String(value))},${column.precision ?? 22},${column.scale ?? 9})`
    if (/^(?:U?int\d+|Float|Double)$/i.test(type))
        return `${type}(${quoteYdbString(String(value))})`
    if (/^Interval(?:64)?$/.test(type))
        return `CAST(${BigInt(value)}l AS ${type})`
    if (type === "Bool") return value ? "true" : "false"
    if (type === "String")
        return quoteYdbBytes(
            value instanceof Uint8Array ? value : Buffer.from(String(value)),
        )
    if (type === "Json" || type === "JsonDocument")
        return `${type}(${quoteYdbString(JSON.stringify(value))})`
    if (/^(?:Date|Datetime|Timestamp)(?:32|64)?$/.test(type)) {
        let text = value instanceof Date ? value.toISOString() : String(value)
        if (type === "Date" || type === "Date32") text = text.split("T")[0]
        return `${type}(${quoteYdbString(text)})`
    }
    if (type === "Uuid") return `Uuid(${quoteYdbString(String(value))})`
    return quoteYdbString(String(value)) + (type === "Utf8" ? "u" : "")
}

/**
 * Canonical, typed comparison of defaults returned as wire literals by YDB.
 *
 * @param sql
 * @param column
 */
export function ydbDefaultKey(
    sql: string | undefined,
    column: Pick<TableColumn, "type" | "precision" | "scale">,
): string {
    if (sql === undefined || sql === null) return "none"
    const value = ydbDefaultValue(sql)
    if (value === null) return "none"
    if (/^(?:U?int\d+|Interval(?:64)?)$/i.test(column.type))
        return `integer:${BigInt(value as string)}`
    if (/^(Float|Double)$/i.test(column.type)) {
        const number = Number(value)
        return `float:${column.type === "Float" ? Math.fround(number) : number}`
    }
    if (/^(Json|JsonDocument)$/.test(column.type)) {
        const json = typeof value === "string" ? JSON.parse(value) : value
        const ordered = (input: any): any =>
            Array.isArray(input)
                ? input.map(ordered)
                : input && typeof input === "object"
                  ? Object.fromEntries(
                        Object.keys(input)
                            .sort()
                            .map((key) => [key, ordered(input[key])]),
                    )
                  : input
        return `json:${JSON.stringify(ordered(json))}`
    }
    if (column.type === "Uuid") return `uuid:${String(value).toLowerCase()}`
    if (column.type === "Datetime64")
        return `datetime64:${String(value).replace(/\.000Z$/, "Z")}`
    if (/^(Date|Datetime|Timestamp)$/.test(column.type)) {
        const text =
            column.type === "Date"
                ? `${String(value).split("T")[0]}T00:00:00Z`
                : String(value)
        return `date:${new Date(text).getTime()}`
    }
    if (column.type === "Timestamp64") {
        const text = String(value)
        return `timestamp64:${text.replace(/(?:\.(\d{1,6}))?Z$/, (_, fraction?: string) => `.${(fraction ?? "").padEnd(6, "0")}Z`)}`
    }
    if (column.type === "Decimal") {
        const match = /^([+-]?)(\d+)(?:\.(\d+))?$/.exec(String(value))
        if (!match) throw new TypeORMError("YDB: invalid Decimal DEFAULT")
        const scale = column.scale ?? 9
        const fraction = match[3] ?? ""
        // Precision/scale changes are compared separately; retain significant
        // fractional digits so 1.25 and 1.250000000 compare identically.
        const significant = fraction.replace(/0+$/, "")
        if (significant.length > scale)
            throw new TypeORMError("YDB: Decimal DEFAULT exceeds scale")
        const integer = BigInt(
            (match[1] === "-" ? "-" : "") + match[2] + significant,
        )
        return `decimal:${integer}:${integer === 0n ? 0 : significant.length}`
    }
    return `${typeof value}:${typeof value === "object" ? JSON.stringify(value) : String(value)}`
}

/**
 *
 * @param index
 * @param creatingTable
 */
export function validateYdbIndex(
    index: TableIndex,
    creatingTable: boolean,
): void {
    if (index.isUnique && !creatingTable)
        throw new TypeORMError(
            "YDB: unique indexes can only be defined in CREATE TABLE; use an explicit data migration",
        )
    if (index.isSpatial || index.isFulltext || index.where || index.type)
        throw new TypeORMError(
            "YDB: partial, spatial, fulltext and custom index types are not supported",
        )
    if (!index.columnNames.length)
        throw new TypeORMError("YDB: an index requires columns")
}

/**
 *
 * @param driver
 * @param column
 * @param adding
 */
export function validateYdbColumn(
    driver: YdbDriver,
    column: TableColumn,
    adding = false,
): void {
    if (
        column.isArray ||
        column.asExpression ||
        column.generatedType ||
        column.onUpdate ||
        column.comment ||
        column.charset ||
        column.collation
    )
        throw new TypeORMError(
            `YDB: unsupported options on column "${column.name}"`,
        )
    const type = driver.normalizeType(column)
    if (!driver.supportedDataTypes.includes(type as any))
        throw new TypeORMError(`YDB: unsupported column type ${type}`)
    if (
        column.isGenerated &&
        column.generationStrategy !== "increment" &&
        column.generationStrategy !== "uuid"
    )
        throw new TypeORMError(
            "YDB: only increment and client-side uuid generation are supported",
        )
    if (
        column.isGenerated &&
        column.generationStrategy === "increment" &&
        (!column.isPrimary || !["Int16", "Int32", "Int64"].includes(type))
    )
        throw new TypeORMError(
            "YDB: Serial requires an Int16, Int32 or Int64 primary key",
        )
    if (
        column.isGenerated &&
        column.generationStrategy === "increment" &&
        column.default != null
    )
        throw new TypeORMError(
            "YDB: Serial columns cannot specify another DEFAULT",
        )
    if (
        adding &&
        (column.isPrimary ||
            (column.isGenerated && column.generationStrategy === "increment"))
    )
        throw new TypeORMError(
            "YDB: adding primary key or Serial columns to an existing table is not supported",
        )
    if (
        column.default !== undefined &&
        column.default !== null &&
        ydbDefaultValue(String(column.default)) === null &&
        !column.isNullable
    )
        throw new TypeORMError("YDB: NOT NULL columns cannot have DEFAULT NULL")
    if (
        adding &&
        !column.isNullable &&
        (column.default == null ||
            ydbDefaultValue(String(column.default)) === null)
    )
        throw new TypeORMError(
            `YDB: adding NOT NULL column "${column.name}" requires a non-null literal DEFAULT`,
        )
}

/**
 *
 * @param driver
 * @param table
 */
export function validateYdbTable(driver: YdbDriver, table: Table): void {
    if (!table.primaryColumns.length)
        throw new TypeORMError(
            `YDB: table "${table.name}" requires a primary key`,
        )
    if (
        table.foreignKeys.length ||
        table.checks.length ||
        table.exclusions.length
    )
        throw new TypeORMError(
            "YDB: FOREIGN KEY, CHECK and EXCLUDE constraints are not supported",
        )
    if (table.comment)
        throw new TypeORMError("YDB: table comments are not supported")
    for (const column of table.columns) validateYdbColumn(driver, column)
    const names = new Set(table.columns.map((column) => column.name))
    if (names.size !== table.columns.length)
        throw new TypeORMError("YDB: duplicate column names")
    for (const index of table.indices) {
        validateYdbIndex(index, true)
        if (index.columnNames.some((column) => !names.has(column)))
            throw new TypeORMError("YDB: index references an unknown column")
    }
}
