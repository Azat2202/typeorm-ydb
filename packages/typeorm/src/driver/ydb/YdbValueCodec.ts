import type { Type, Value } from "@ydbjs/api/value"
import { TypeORMError } from "../../error/TypeORMError"
import type { YdbValueModules } from "./YdbParameters"

const DAY = 86400000000n
const MIN_DAY = -53375809n
const MAX_DAY = 53375807n

/** A wire-compatible parameter, deliberately independent of SDK type inference. */
export class YdbTypedValue {
    readonly type: { encode(): Type }

    constructor(
        type: Type,
        private readonly value: Value,
    ) {
        this.type = { encode: () => type }
    }

    encode(): Value {
        return this.value
    }
}

/**
 * Repairs SDK 6 Interval's int32 encoding, also inside typed containers.
 *
 * @param value
 * @param type
 * @param api
 */
export function encodeYdbParameter(value: Value, type: Type, api: any): Value {
    const descriptor = type.type
    if (
        descriptor.case === "typeId" &&
        descriptor.value === api.Type_PrimitiveTypeId.INTERVAL
    ) {
        const input = (value.value as any).value
        if (typeof input === "number" && !Number.isSafeInteger(input))
            throw new TypeORMError("YDB Interval: unsafe integer parameter")
        return encodeYdbSpecial("Interval", BigInt(input), api).encode()
    }
    if (
        descriptor.case === "optionalType" &&
        value.value.case !== "nullFlagValue"
    ) {
        return value.value.case === "nestedValue"
            ? {
                  ...value,
                  value: {
                      case: "nestedValue",
                      value: encodeYdbParameter(
                          value.value.value,
                          descriptor.value.item!,
                          api,
                      ),
                  },
              }
            : encodeYdbParameter(value, descriptor.value.item!, api)
    }
    if (descriptor.case === "listType")
        return {
            ...value,
            items: value.items.map((item) =>
                encodeYdbParameter(item, descriptor.value.item!, api),
            ),
        }
    if (descriptor.case === "tupleType")
        return {
            ...value,
            items: value.items.map((item, i) =>
                encodeYdbParameter(item, descriptor.value.elements[i], api),
            ),
        }
    if (descriptor.case === "structType")
        return {
            ...value,
            items: value.items.map((item, i) =>
                encodeYdbParameter(
                    item,
                    descriptor.value.members[i].type!,
                    api,
                ),
            ),
        }
    if (descriptor.case === "dictType")
        return {
            ...value,
            pairs: value.pairs.map((pair) => ({
                ...pair,
                key: encodeYdbParameter(pair.key!, descriptor.value.key!, api),
                payload: encodeYdbParameter(
                    pair.payload!,
                    descriptor.value.payload!,
                    api,
                ),
            })),
        }
    return value
}

/**
 * Builds the types which SDK 6 cannot encode correctly.
 *
 * @param name
 * @param input
 * @param api
 * @param precision
 * @param scale
 */
export function encodeYdbSpecial(
    name: string,
    input: unknown,
    api: any,
    precision = 22,
    scale = 9,
): YdbTypedValue {
    const fail = (message: string): never => {
        throw new TypeORMError(`YDB ${name}: ${message}`)
    }
    let type: any
    let value: any
    if (name === "Decimal") {
        if (
            !Number.isInteger(precision) ||
            precision < 1 ||
            precision > 35 ||
            !Number.isInteger(scale) ||
            scale < 0 ||
            scale > precision
        )
            fail("invalid precision or scale")
        if (typeof input !== "string" && typeof input !== "bigint")
            fail("pass a decimal string or bigint, not a number")
        const match = /^([+-]?)(\d+)(?:\.(\d+))?$/.exec(String(input))
        if (!match) fail("expected a finite decimal string")
        const fraction = match![3] ?? ""
        if (fraction.length > scale) fail("value exceeds column scale")
        let integer = BigInt(match![2] + fraction.padEnd(scale, "0"))
        if (integer >= 10n ** BigInt(precision))
            fail("value exceeds column precision")
        if (match![1] === "-") integer = -integer
        const bits = BigInt.asUintN(128, integer)
        type = { type: { case: "decimalType", value: { precision, scale } } }
        value = {
            value: { case: "low128", value: BigInt.asUintN(64, bits) },
            high128: bits >> 64n,
        }
    } else {
        let integer: bigint
        if (name === "Interval" || name === "Interval64") {
            if (
                typeof input !== "bigint" &&
                (typeof input !== "string" || !/^[+-]?\d+$/.test(input))
            )
                fail("expected an integer microsecond string or bigint")
            integer = BigInt(input as string)
            const limit =
                name === "Interval"
                    ? 49673n * DAY
                    : (MAX_DAY - MIN_DAY + 1n) * DAY
            if (integer <= -limit || integer >= limit)
                fail("interval out of range")
        } else {
            if (typeof input !== "string") fail("expected an ISO UTC string")
            if (name === "Date32") {
                if (!/^(?:\d{4}|[+-]\d{6})-\d{2}-\d{2}$/.test(input as string))
                    fail("invalid ISO date")
                const date = new Date(`${input}T00:00:00.000Z`)
                if (
                    !Number.isFinite(date.getTime()) ||
                    date.toISOString().split("T")[0] !== input
                )
                    fail("invalid ISO date")
                integer = BigInt(date.getTime()) / 86400000n
            } else {
                const match =
                    /^((?:\d{4}|[+-]\d{6})-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,6}))?Z$/.exec(
                        input as string,
                    )
                if (!match) fail("invalid ISO UTC timestamp")
                const date = new Date(match![1] + ".000Z")
                if (
                    !Number.isFinite(date.getTime()) ||
                    date.toISOString().slice(0, -5) !== match![1]
                )
                    fail("invalid ISO UTC timestamp")
                const fraction = match![2] ?? ""
                if (name === "Datetime64" && /[1-9]/.test(fraction))
                    fail("Datetime64 has second precision")
                integer =
                    BigInt(date.getTime()) * 1000n +
                    BigInt(fraction.padEnd(6, "0"))
                if (name === "Datetime64") integer /= 1000000n
            }
            const factor =
                name === "Date32" ? 1n : name === "Datetime64" ? 86400n : DAY
            if (
                integer < MIN_DAY * factor ||
                integer >= (MAX_DAY + 1n) * factor
            )
                fail("date out of range")
        }
        const id = api.Type_PrimitiveTypeId[name.toUpperCase()]
        type = { type: { case: "typeId", value: id } }
        value = {
            value: {
                case: name === "Date32" ? "int32Value" : "int64Value",
                value: name === "Date32" ? Number(integer) : integer,
            },
        }
    }
    return new YdbTypedValue(type, value)
}

/**
 * Decodes wire values using server column types, including nested containers.
 *
 * @param value
 * @param type
 * @param api
 * @param modules
 */
export function decodeYdbValue(
    value: Value,
    type: Type,
    api: any,
    modules: YdbValueModules,
): any {
    const descriptor = type.type
    switch (descriptor.case) {
        case "optionalType":
            if (value.value.case === "nullFlagValue") return null
            return decodeYdbValue(
                value.value.case === "nestedValue" ? value.value.value : value,
                descriptor.value.item!,
                api,
                modules,
            )
        case "decimalType": {
            if (value.value.case !== "low128")
                throw new TypeORMError("YDB: malformed Decimal value")
            const integer = BigInt.asIntN(
                128,
                (value.high128 << 64n) | value.value.value,
            )
            const { precision, scale } = descriptor.value
            const abs = integer < 0n ? -integer : integer
            if (abs >= 10n ** BigInt(precision))
                throw new TypeORMError(
                    "YDB: non-finite or out-of-range Decimal value",
                )
            const digits = abs.toString().padStart(scale + 1, "0")
            return (
                (integer < 0n ? "-" : "") +
                (scale
                    ? digits.slice(0, -scale) + "." + digits.slice(-scale)
                    : digits)
            )
        }
        case "listType":
            return value.items.map((item) =>
                decodeYdbValue(item, descriptor.value.item!, api, modules),
            )
        case "tupleType":
            return value.items.map((item, index) =>
                decodeYdbValue(
                    item,
                    descriptor.value.elements[index],
                    api,
                    modules,
                ),
            )
        case "structType":
            return Object.fromEntries(
                descriptor.value.members.map((member, index) => [
                    member.name,
                    decodeYdbValue(
                        value.items[index],
                        member.type!,
                        api,
                        modules,
                    ),
                ]),
            )
        case "dictType":
            return new Map(
                value.pairs.map((pair) => [
                    decodeYdbValue(
                        pair.key!,
                        descriptor.value.key!,
                        api,
                        modules,
                    ),
                    decodeYdbValue(
                        pair.payload!,
                        descriptor.value.payload!,
                        api,
                        modules,
                    ),
                ]),
            )
        case "typeId": {
            const name = api.Type_PrimitiveTypeId[descriptor.value]
            const integer = (value.value as any).value
            if (name === "INTERVAL" || name === "INTERVAL64")
                return String(integer)
            if (name === "DATE32")
                return new Date(Number(integer) * 86400000)
                    .toISOString()
                    .split("T")[0]
            if (name === "DATETIME64")
                return new Date(Number(integer) * 1000)
                    .toISOString()
                    .replace(".000Z", "Z")
            if (name === "TIMESTAMP64") {
                const micros = BigInt(integer)
                // Floor, rather than truncate, for instants before the epoch.
                const seconds =
                    (micros - (((micros % 1000000n) + 1000000n) % 1000000n)) /
                    1000000n
                const fraction = micros - seconds * 1000000n
                return new Date(Number(seconds) * 1000)
                    .toISOString()
                    .replace(
                        ".000Z",
                        `.${fraction.toString().padStart(6, "0")}Z`,
                    )
            }
        }
    }
    return modules.value.toJs(modules.value.fromYdb(value, type))
}
