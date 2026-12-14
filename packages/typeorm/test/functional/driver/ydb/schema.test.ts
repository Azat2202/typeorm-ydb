import "reflect-metadata"
import { expect } from "chai"
import sinon from "sinon"
import { DataSource } from "../../../../src/data-source/DataSource"
import { EntitySchema } from "../../../../src/entity-schema/EntitySchema"
import { Table } from "../../../../src/schema-builder/table/Table"
import { TableColumn } from "../../../../src/schema-builder/table/TableColumn"
import { TableIndex } from "../../../../src/schema-builder/table/TableIndex"
import { View } from "../../../../src/schema-builder/view/View"
import { ViewEntity } from "../../../../src/decorator/entity-view/ViewEntity"
import { ViewColumn } from "../../../../src/decorator/columns/ViewColumn"
import {
    closeTestingConnections,
    createTestingConnections,
} from "../../../utils/test-utils"

const account = new EntitySchema({
    name: "YdbSchemaAccount",
    tableName: "ydb_schema_account",
    columns: {
        id: { type: "Int32", primary: true, generated: true },
        name: { type: "Utf8", default: "anonymous", unique: true },
        amount: { type: "Decimal", precision: 22, scale: 9, default: "1.25" },
        count: { type: "Int64", default: "42" },
        enabled: { type: "Bool", default: false },
        note: { type: "Utf8", nullable: true },
        createdAt: { type: "Timestamp", createDate: true },
        updatedAt: { type: "Timestamp", updateDate: true },
    },
    indices: [{ name: "ydb_schema_amount", columns: ["amount"] }],
    uniques: [
        { name: "ydb_schema_unique_name_amount", columns: ["name", "amount"] },
    ],
})

@ViewEntity({
    name: "ydb_schema_view",
    expression: "SELECT id, name FROM `ydb_schema_account`",
})
class AccountView {
    @ViewColumn()
    id: number

    @ViewColumn()
    name: string
}

describe("driver > ydb > schema", () => {
    let sources: DataSource[]
    const tables = [
        "ydb_schema_account",
        "ydb_schema_manual",
        "ydb_schema_renamed",
        "ydb_schema_no_pk",
        "ydb_schema_composite",
        "ydb_schema_defaults",
        "ydb_schema_evolution",
        "ydb_schema_dir/deep/nested",
    ]
    before(async () => {
        sources = await createTestingConnections({ enabledDrivers: ["ydb"] })
        for (const source of sources) {
            await source.query("DROP VIEW IF EXISTS `ydb_schema_view`")
            await source.query("DROP VIEW IF EXISTS `ydb_schema_manual_view`")
            for (const table of tables)
                await source.query(`DROP TABLE IF EXISTS \`${table}\``)
        }
    })
    after(async () => {
        for (const source of sources ?? []) {
            await source.query("DROP VIEW IF EXISTS `ydb_schema_view`")
            await source.query("DROP VIEW IF EXISTS `ydb_schema_manual_view`")
            for (const table of tables)
                await source.query(`DROP TABLE IF EXISTS \`${table}\``)
            // Remove only metadata owned by this suite, not other views' records.
            const runner = source.createQueryRunner()
            try {
                if (await runner.hasTable(source.metadataTableName))
                    await source.query(
                        `DELETE FROM \`${source.metadataTableName}\` WHERE name = 'ydb_schema_view'u`,
                    )
            } finally {
                await runner.release()
            }
        }
        await closeTestingConnections(sources)
    })

    it("synchronizes twice across fresh connections without a second DDL", async () => {
        for (const source of sources) {
            const options = {
                ...source.options,
                entities: [account, AccountView],
                synchronize: true,
            }
            const first = new DataSource(options)
            try {
                await first.initialize()
                const saved = await first
                    .getRepository("YdbSchemaAccount")
                    .save({ name: "first" })
                expect(saved.id).to.be.a("number")
                expect(saved.createdAt).to.be.instanceOf(Date)
                expect(
                    await first.getRepository(AccountView).find(),
                ).to.have.length(1)
            } finally {
                if (first.isInitialized) await first.destroy()
            }
            const second = new DataSource(options)
            const queries = sinon.spy(second.logger, "logQuery")
            try {
                await second.initialize()
                expect(
                    queries.args
                        .map(([sql]) => sql)
                        .filter((sql) => /^(CREATE|ALTER|DROP)\b/i.test(sql)),
                ).to.deep.equal([])
                expect(
                    (await second.driver.createSchemaBuilder().log()).upQueries,
                ).to.deep.equal([])
                expect(
                    await second.getRepository("YdbSchemaAccount").count(),
                ).to.equal(1)
                const runner = second.createQueryRunner()
                try {
                    const table = await runner.getTable("ydb_schema_account")
                    expect(
                        table!.columns.find((column) => column.name === "id")!
                            .isGenerated,
                    ).to.equal(true)
                    expect(
                        table!.columns.find(
                            (column) => column.name === "amount",
                        )!.scale,
                    ).to.equal(9)
                    expect(
                        table!.indices.some((index) => index.isUnique),
                    ).to.equal(true)
                    expect(
                        await runner.hasTable("no_such_schema_table"),
                    ).to.equal(false)
                    expect(
                        await runner.hasColumn("ydb_schema_account", "note"),
                    ).to.equal(true)
                    expect(
                        await runner.hasColumn("ydb_schema_account", "missing"),
                    ).to.equal(false)
                    expect(await runner.hasTable("ydb_schema_view")).to.equal(
                        false,
                    )
                    const views = await runner.getViews(["ydb_schema_view"])
                    expect(views).to.have.length(1)
                    expect(views[0].expression).to.equal(
                        "SELECT id, name FROM `ydb_schema_account`",
                    )
                    expect(
                        (await runner.getTables()).some(
                            (table) => table.name === "ydb_schema_account",
                        ),
                    ).to.equal(true)
                } finally {
                    await runner.release()
                }
            } finally {
                queries.restore()
                if (second.isInitialized) await second.destroy()
            }
        }
    })

    it("supports table, column, index and view lifecycle", async () => {
        for (const source of sources) {
            const runner = source.createQueryRunner()
            try {
                const table = new Table({
                    name: "ydb_schema_manual",
                    columns: [
                        { name: "id", type: "Int32", isPrimary: true },
                        { name: "value", type: "Utf8", isNullable: true },
                    ],
                })
                await runner.createTable(table)
                await runner.createTable(table, true)
                await runner.query(
                    "INSERT INTO `ydb_schema_manual` (id, value) VALUES (1, 'v'u)",
                )
                await expect(
                    runner.addColumn(
                        table,
                        new TableColumn({ name: "bad", type: "Utf8" }),
                    ),
                ).to.be.rejectedWith("requires a non-null literal DEFAULT")
                await runner.addColumn(
                    table,
                    new TableColumn({
                        name: "extra",
                        type: "Int32",
                        default: "7",
                    }),
                )
                expect(
                    await runner.query("SELECT extra FROM `ydb_schema_manual`"),
                ).to.deep.equal([{ extra: 7 }])
                await runner.createIndex(
                    "ydb_schema_manual",
                    new TableIndex({
                        name: "ydb_schema_value",
                        columnNames: ["value"],
                    }),
                )
                expect(
                    (await runner.getTable("ydb_schema_manual"))!.indices,
                ).to.have.length(1)
                await runner.dropIndex("ydb_schema_manual", "ydb_schema_value")
                await runner.dropColumn("ydb_schema_manual", "extra")
                expect(
                    await runner.hasColumn("ydb_schema_manual", "extra"),
                ).to.equal(false)
                await runner.createView(
                    new View({
                        name: "ydb_schema_manual_view",
                        expression: "SELECT id FROM `ydb_schema_manual`",
                    }),
                )
                expect(
                    await runner.query(
                        "SELECT * FROM `ydb_schema_manual_view`",
                    ),
                ).to.deep.equal([{ id: 1 }])
                await runner.dropView("ydb_schema_manual_view")
                await runner.renameTable(
                    "ydb_schema_manual",
                    "ydb_schema_renamed",
                )
                expect(await runner.hasTable("ydb_schema_manual")).to.equal(
                    false,
                )
                expect(await runner.hasTable("ydb_schema_renamed")).to.equal(
                    true,
                )
                expect(
                    await runner.query(
                        "SELECT value FROM `ydb_schema_renamed`",
                    ),
                ).to.deep.equal([{ value: "v" }])
                await runner.dropTable("ydb_schema_renamed")
                await runner.dropTable("ydb_schema_renamed", true)
            } finally {
                await runner.release()
            }
        }
    })

    it("rejects unsafe synchronization before executing any DDL", async () => {
        for (const source of sources) {
            const renamed: EntitySchema<any>["options"]["columns"] = {
                ...account.options.columns,
            }
            delete renamed.note
            renamed.renamedNote = { type: "Utf8", nullable: true }
            const variants: {
                columns: EntitySchema<any>["options"]["columns"]
                indices?: typeof account.options.indices
                message: string
            }[] = [
                {
                    columns: {
                        ...account.options.columns,
                        note: { type: "Int32", nullable: true },
                    },
                    indices: [],
                    message: "changing existing columns",
                },
                {
                    columns: {
                        ...account.options.columns,
                        note: { type: "Utf8" },
                    },
                    message: "changing existing columns",
                },
                { columns: renamed, message: "automatic column renaming" },
                {
                    columns: {
                        ...account.options.columns,
                        added: { type: "Utf8" },
                    },
                    message: "requires a non-null literal DEFAULT",
                },
                {
                    columns: account.options.columns,
                    indices: [
                        ...account.options.indices!,
                        {
                            name: "new_unique",
                            columns: ["id", "name"],
                            unique: true,
                        },
                    ],
                    message: "only be defined in CREATE TABLE",
                },
            ]
            for (const variant of variants) {
                const modified = new EntitySchema({
                    name: "YdbSchemaAccount",
                    tableName: "ydb_schema_account",
                    columns: variant.columns,
                    indices: variant.indices ?? account.options.indices,
                })
                const connection = new DataSource({
                    ...source.options,
                    entities: [modified],
                })
                await connection.initialize()
                const queries = sinon.spy(connection.logger, "logQuery")
                try {
                    await expect(connection.synchronize()).to.be.rejectedWith(
                        variant.message,
                    )
                    expect(
                        queries.args
                            .map(([sql]) => sql)
                            .filter((sql) =>
                                /^(CREATE|ALTER|DROP)\b/i.test(sql),
                            ),
                    ).to.deep.equal([])
                } finally {
                    queries.restore()
                    await connection.destroy()
                }
            }
        }
    })

    it("preserves composite key order and rejects unsupported DDL", async () => {
        for (const source of sources) {
            const runner = source.createQueryRunner()
            try {
                await expect(
                    runner.createTable(
                        new Table({
                            name: "ydb_schema_no_pk",
                            columns: [{ name: "x", type: "Int32" }],
                        }),
                    ),
                ).to.be.rejectedWith("requires a primary key")
                const table = new Table({
                    name: "ydb_schema_composite",
                    columns: [
                        { name: "b", type: "Int32", isPrimary: true },
                        { name: "a", type: "Int32", isPrimary: true },
                        { name: "v", type: "Utf8", isNullable: true },
                    ],
                    indices: [
                        {
                            name: "ydb_schema_unique_v",
                            columnNames: ["v"],
                            isUnique: true,
                        },
                    ],
                })
                await runner.createTable(table)
                expect(
                    (await runner.getTable(table.name))!.primaryColumns.map(
                        (column) => column.name,
                    ),
                ).to.deep.equal(["b", "a"])
                await runner.query(
                    "INSERT INTO `ydb_schema_composite` (b,a,v) VALUES (1,1,'same'u)",
                )
                await expect(
                    runner.query(
                        "INSERT INTO `ydb_schema_composite` (b,a,v) VALUES (2,1,'same'u)",
                    ),
                ).to.be.rejected
                await runner.dropIndex(table, "ydb_schema_unique_v")
                await runner.query(
                    "INSERT INTO `ydb_schema_composite` (b,a,v) VALUES (2,1,'same'u)",
                )
                await expect(
                    runner.createIndex(
                        table,
                        new TableIndex({ columnNames: ["v"], isUnique: true }),
                    ),
                ).to.be.rejectedWith("only be defined in CREATE TABLE")
                await expect(runner.renameColumn(table, "v", "v2")).to.be
                    .rejected
                await expect(
                    runner.changeColumn(
                        table,
                        "v",
                        new TableColumn({ name: "v", type: "Int32" }),
                    ),
                ).to.be.rejected
                await expect(
                    runner.addColumn(
                        table,
                        new TableColumn({
                            name: "dynamic",
                            type: "Timestamp",
                            default: "CurrentUtcTimestamp()",
                        }),
                    ),
                ).to.be.rejectedWith("DEFAULT must be a literal")
                await runner.startTransaction()
                await expect(runner.dropTable(table)).to.be.rejectedWith(
                    "DDL cannot run inside a transaction",
                )
                await runner.rollbackTransaction()
            } finally {
                await runner.release()
            }
        }
    })

    it("round trips typed literal defaults without false differences", async () => {
        for (const source of sources) {
            const schema = new EntitySchema({
                name: "YdbSchemaDefaults",
                tableName: "ydb_schema_defaults",
                columns: {
                    id: { type: "Int32", primary: true },
                    int: { type: "Uint64", default: "18446744073709551615" },
                    float: { type: "Float", default: 0.1 },
                    double: { type: "Double", default: 0.1 },
                    date: { type: "Date", default: "2020-01-02" },
                    time: {
                        type: "Timestamp",
                        default: "2020-01-02T03:04:05.000Z",
                    },
                    date32: { type: "Date32", default: "1960-01-02" },
                    datetime64: {
                        type: "Datetime64",
                        default: "1960-01-02T03:04:05Z",
                    },
                    timestamp64: {
                        type: "Timestamp64",
                        default: "1969-12-31T23:59:59.999999Z",
                    },
                    interval: { type: "Interval", default: "4294967296" },
                    interval64: {
                        type: "Interval64",
                        default: "9007199254740993",
                    },
                    bytes: {
                        type: "String",
                        default: Buffer.from([0, 255, 92, 39, 34, 128]),
                    },
                    json: {
                        type: "Json",
                        default: { z: 1, a: [true, "text"] },
                    },
                    document: {
                        type: "JsonDocument",
                        default: { z: 1, a: [true, "text"] },
                    },
                    uuid: {
                        type: "Uuid",
                        default: "01234567-89ab-cdef-0123-456789abcdef",
                    },
                    text: {
                        type: "Utf8",
                        default: "Привет 'quotes' \\ backslash\nline",
                    },
                },
            })
            const connection = new DataSource({
                ...source.options,
                entities: [schema],
                synchronize: true,
            })
            try {
                await connection.initialize()
                expect(
                    (await connection.driver.createSchemaBuilder().log())
                        .upQueries,
                ).to.deep.equal([])
                await connection.query(
                    "INSERT INTO `ydb_schema_defaults` (id) VALUES (1)",
                )
                const row = await connection
                    .getRepository("YdbSchemaDefaults")
                    .findOneByOrFail({ id: 1 })
                expect(row.int).to.equal("18446744073709551615")
                expect(row.interval64).to.equal("9007199254740993")
                expect(row.timestamp64).to.equal("1969-12-31T23:59:59.999999Z")
                expect(row.bytes).to.deep.equal(
                    schema.options.columns.bytes!.default,
                )
                expect(row.document).to.deep.equal(
                    schema.options.columns.document!.default,
                )
                expect(row.text).to.equal(schema.options.columns.text!.default)
            } finally {
                if (connection.isInitialized) await connection.destroy()
            }
        }
    })

    it("normalizes nested directory and absolute table paths", async () => {
        for (const source of sources) {
            const schema = new EntitySchema({
                name: "YdbSchemaNested",
                schema: "ydb_schema_dir/deep",
                tableName: "nested",
                columns: {
                    id: { type: "Int64", primary: true, generated: true },
                    value: { type: "Utf8", nullable: true },
                },
            })
            const connection = new DataSource({
                ...source.options,
                entities: [schema],
                synchronize: true,
            })
            try {
                await connection.initialize()
                expect(
                    (await connection.driver.createSchemaBuilder().log())
                        .upQueries,
                ).to.deep.equal([])
                const runner = connection.createQueryRunner()
                try {
                    const relative = "ydb_schema_dir/deep/nested"
                    const absolute = `${connection.driver.database}/${relative}`
                    expect(await runner.hasTable(absolute)).to.equal(true)
                    expect(
                        await runner.getTables([relative, absolute]),
                    ).to.have.length(1)
                    expect(
                        (await runner.getTables()).some(
                            (table) => table.name === relative,
                        ),
                    ).to.equal(true)
                    expect(await runner.hasColumn(absolute, "value")).to.equal(
                        true,
                    )
                    await expect(
                        runner.hasTable("../outside"),
                    ).to.be.rejectedWith("schema path must be inside")
                    await expect(
                        runner.hasTable("/another_database/table"),
                    ).to.be.rejectedWith("schema path must be inside")
                } finally {
                    await runner.release()
                }
                const saved = await connection
                    .getRepository("YdbSchemaNested")
                    .save({ value: "nested" })
                expect(saved.id).to.be.a("string")
            } finally {
                if (connection.isInitialized) await connection.destroy()
            }
        }
    })

    it("synchronizes supported incremental changes and retains existing rows", async () => {
        for (const source of sources) {
            const columns: EntitySchema<any>["options"]["columns"] = {
                id: { type: "Int32", primary: true },
                old: { type: "Utf8", nullable: true },
            }
            const phases = [
                {
                    columns: { ...columns },
                    indices: [{ name: "old_index", columns: ["old"] }],
                },
                {
                    columns: {
                        ...columns,
                        note: { type: "Utf8" as const, nullable: true },
                    },
                },
                {
                    columns: {
                        ...columns,
                        note: { type: "Utf8" as const, nullable: true },
                        required: { type: "Int32" as const, default: 7 },
                    },
                },
                {
                    columns: {
                        id: columns.id,
                        note: { type: "Utf8" as const, nullable: true },
                        required: { type: "Int32" as const, default: 7 },
                    },
                    indices: [
                        { name: "required_index", columns: ["required"] },
                    ],
                },
            ]
            for (let index = 0; index < phases.length; index++) {
                const schema = new EntitySchema({
                    name: "YdbSchemaEvolution",
                    tableName: "ydb_schema_evolution",
                    ...phases[index],
                })
                const connection = new DataSource({
                    ...source.options,
                    entities: [schema],
                    synchronize: true,
                })
                try {
                    await connection.initialize()
                    if (index === 0)
                        await connection.query(
                            "INSERT INTO `ydb_schema_evolution` (id, old) VALUES (1, 'keep'u)",
                        )
                    expect(
                        await connection
                            .getRepository("YdbSchemaEvolution")
                            .count(),
                    ).to.equal(1)
                    expect(
                        (await connection.driver.createSchemaBuilder().log())
                            .upQueries,
                    ).to.deep.equal([])
                    if (index >= 2)
                        expect(
                            (
                                await connection
                                    .getRepository("YdbSchemaEvolution")
                                    .findOneByOrFail({ id: 1 })
                            ).required,
                        ).to.equal(7)
                } finally {
                    if (connection.isInitialized) await connection.destroy()
                }
            }
        }
    })
})
