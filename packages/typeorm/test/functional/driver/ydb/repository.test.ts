import "reflect-metadata"
import { expect } from "chai"
import { DataSource } from "../../../../src/data-source/DataSource"
import type { YdbDataSourceOptions } from "../../../../src/driver/ydb/YdbDataSourceOptions"
import { PessimisticLockTransactionRequiredError } from "../../../../src/error/PessimisticLockTransactionRequiredError"
import { TypeORMError } from "../../../../src/error/TypeORMError"
import {
    closeTestingConnections,
    createTestingConnections,
    setupSingleTestingConnection,
} from "../../../utils/test-utils"
import { YdbCascade } from "./entity/YdbCascade"
import { YdbCategory } from "./entity/YdbCategory"
import { YdbNote } from "./entity/YdbNote"
import { YdbPair } from "./entity/YdbPair"
import { YdbPhoto } from "./entity/YdbPhoto"
import { YdbToken } from "./entity/YdbToken"
import { YdbUser } from "./entity/YdbUser"

const TABLES: Record<string, string> = {
    ydb_user:
        "id Serial, name Utf8, status Utf8, createdAt Timestamp, updatedAt Timestamp, version Int32, PRIMARY KEY (id)",
    ydb_photo: "id Serial, url Utf8, userId Int32, PRIMARY KEY (id)",
    ydb_category: "id Serial, name Utf8, PRIMARY KEY (id)",
    ydb_photo_category:
        "photoId Int32, categoryId Int32, PRIMARY KEY (photoId, categoryId)",
    ydb_token: "id Uuid, value Utf8, PRIMARY KEY (id)",
    ydb_pair: "a Int32, b Utf8, note Utf8, PRIMARY KEY (a, b)",
    ydb_note: "id Serial, text Utf8, deletedAt Timestamp, PRIMARY KEY (id)",
}

describe("driver > ydb > repository", () => {
    let dataSources: DataSource[]
    before(async () => {
        dataSources = await createTestingConnections({
            entities: [
                YdbUser,
                YdbPhoto,
                YdbCategory,
                YdbToken,
                YdbPair,
                YdbNote,
            ],
            enabledDrivers: ["ydb"],
        })
        for (const dataSource of dataSources) {
            for (const [name, columns] of Object.entries(TABLES)) {
                await dataSource.query(`DROP TABLE IF EXISTS \`${name}\``)
                await dataSource.query(`CREATE TABLE \`${name}\` (${columns})`)
            }
        }
    })
    beforeEach(async () => {
        for (const dataSource of dataSources) {
            for (const name of Object.keys(TABLES)) {
                await dataSource.query(`DELETE FROM \`${name}\``)
            }
        }
    })
    after(async () => {
        for (const dataSource of dataSources ?? []) {
            for (const name of Object.keys(TABLES)) {
                await dataSource.query(`DROP TABLE IF EXISTS \`${name}\``)
            }
        }
        await closeTestingConnections(dataSources)
    })

    it("should insert entities and fill generated values", () =>
        Promise.all(
            dataSources.map(async (dataSource) => {
                const repository = dataSource.getRepository(YdbUser)
                const user = await repository.save(
                    repository.create({ name: "Alice" }),
                )

                expect(user.id).to.be.a("number")
                expect(user.status).to.equal("draft")
                expect(user.version).to.equal(1)
                expect(user.createdAt).to.be.instanceOf(Date)
                expect(user.updatedAt).to.be.instanceOf(Date)

                const loaded = await repository.findOneByOrFail({ id: user.id })
                expect(loaded).to.deep.equal(user)
            }),
        ))

    it("should insert several entities with their own ids", () =>
        Promise.all(
            dataSources.map(async (dataSource) => {
                const repository = dataSource.getRepository(YdbUser)
                const users = await repository.save([
                    repository.create({ name: "a" }),
                    repository.create({ name: "b" }),
                    repository.create({ name: "c" }),
                ])

                for (const user of users) {
                    const loaded = await repository.findOneByOrFail({
                        id: user.id,
                    })
                    expect(loaded.name).to.equal(user.name)
                }
                expect(new Set(users.map((user) => user.id)).size).to.equal(3)
            }),
        ))

    it("should update entities and bump version and update date", () =>
        Promise.all(
            dataSources.map(async (dataSource) => {
                const repository = dataSource.getRepository(YdbUser)
                const user = await repository.save(
                    repository.create({ name: "Bob" }),
                )
                const { updatedAt } = user

                user.name = "Robert"
                await repository.save(user)

                expect(user.version).to.equal(2)
                expect(user.updatedAt.getTime()).to.be.greaterThan(
                    updatedAt.getTime(),
                )

                const loaded = await repository.findOneByOrFail({ id: user.id })
                expect(loaded.name).to.equal("Robert")
                expect(loaded.version).to.equal(2)

                const result = await repository.update(
                    { id: user.id },
                    { status: "published" },
                )
                expect(result.affected).to.equal(1)
                expect(
                    (await repository.findOneByOrFail({ id: user.id })).status,
                ).to.equal("published")
            }),
        ))

    it("should load relations", () =>
        Promise.all(
            dataSources.map(async (dataSource) => {
                const [nature, city] = await dataSource
                    .getRepository(YdbCategory)
                    .save([{ name: "nature" }, { name: "city" }])
                const user = await dataSource
                    .getRepository(YdbUser)
                    .save({ name: "Carol" })
                const photoRepository = dataSource.getRepository(YdbPhoto)
                await photoRepository.save([
                    { url: "1.jpg", user, categories: [nature, city] },
                    { url: "2.jpg", user, categories: [city] },
                ])

                const photos = await photoRepository.find({
                    relations: { user: true, categories: true },
                    order: { url: "ASC" },
                })
                expect(photos.map((photo) => photo.url)).to.deep.equal([
                    "1.jpg",
                    "2.jpg",
                ])
                expect(photos[0].user.name).to.equal("Carol")
                expect(
                    photos[0].categories.map((c) => c.name).sort(),
                ).to.deep.equal(["city", "nature"])
                expect(photos[1].categories.map((c) => c.name)).to.deep.equal([
                    "city",
                ])

                const loadedUser = await dataSource
                    .getRepository(YdbUser)
                    .findOneOrFail({
                        where: { id: user.id },
                        relations: { photos: true },
                    })
                expect(loadedUser.photos).to.have.length(2)
            }),
        ))

    it("should paginate and count", () =>
        Promise.all(
            dataSources.map(async (dataSource) => {
                const repository = dataSource.getRepository(YdbUser)
                const users = await repository.save(
                    ["a", "b", "c", "d", "e"].map((name) =>
                        repository.create({ name }),
                    ),
                )
                await dataSource
                    .getRepository(YdbPhoto)
                    .save(users.map((user) => ({ url: user.name, user })))

                const [page, total] = await repository.findAndCount({
                    relations: { photos: true },
                    order: { name: "ASC" },
                    skip: 1,
                    take: 2,
                })
                expect(total).to.equal(5)
                expect(page.map((user) => user.name)).to.deep.equal(["b", "c"])
                expect(page[0].photos).to.have.length(1)

                const rest = await repository.find({
                    order: { name: "ASC" },
                    skip: 3,
                })
                expect(rest.map((user) => user.name)).to.deep.equal(["d", "e"])

                expect(await repository.count()).to.equal(5)
                expect(await repository.countBy({ name: "a" })).to.equal(1)
            }),
        ))

    it("should count entities with a composite primary key", () =>
        Promise.all(
            dataSources.map(async (dataSource) => {
                const repository = dataSource.getRepository(YdbPair)
                await repository.save([
                    { a: 1, b: "x", note: "1x" },
                    { a: 1, b: "y", note: "1y" },
                    { a: 2, b: "x", note: "2x" },
                ])

                expect(await repository.count()).to.equal(3)
                expect(
                    (await repository.findOneByOrFail({ a: 1, b: "y" })).note,
                ).to.equal("1y")
            }),
        ))

    it("should delete and remove entities", () =>
        Promise.all(
            dataSources.map(async (dataSource) => {
                const repository = dataSource.getRepository(YdbUser)
                const [a, b] = await repository.save([
                    repository.create({ name: "a" }),
                    repository.create({ name: "b" }),
                ])

                const result = await repository.delete({ id: a.id })
                expect(result.affected).to.equal(1)

                await repository.remove(b)
                expect(await repository.count()).to.equal(0)
            }),
        ))

    it("should soft delete and restore entities", () =>
        Promise.all(
            dataSources.map(async (dataSource) => {
                const repository = dataSource.getRepository(YdbNote)
                const note = await repository.save({ text: "hello" })

                await repository.softDelete({ id: note.id })
                expect(await repository.findOneBy({ id: note.id })).to.equal(
                    null,
                )
                const deleted = await repository.findOneOrFail({
                    where: { id: note.id },
                    withDeleted: true,
                })
                expect(deleted.deletedAt).to.be.instanceOf(Date)

                await repository.restore({ id: note.id })
                expect(
                    (await repository.findOneByOrFail({ id: note.id }))
                        .deletedAt,
                ).to.equal(null)
            }),
        ))

    it("should upsert by primary key", () =>
        Promise.all(
            dataSources.map(async (dataSource) => {
                const repository = dataSource.getRepository(YdbPair)
                await repository.upsert({ a: 1, b: "x", note: "first" }, [
                    "a",
                    "b",
                ])
                await repository.upsert({ a: 1, b: "x", note: "second" }, [
                    "a",
                    "b",
                ])

                expect(await repository.count()).to.equal(1)
                expect(
                    (await repository.findOneByOrFail({ a: 1, b: "x" })).note,
                ).to.equal("second")

                await expect(
                    repository.upsert({ a: 1, b: "x", note: "third" }, [
                        "note",
                    ]),
                ).to.be.rejectedWith(TypeORMError, "only by the primary key")
            }),
        ))

    it("should generate uuid primary keys on the client", () =>
        Promise.all(
            dataSources.map(async (dataSource) => {
                const repository = dataSource.getRepository(YdbToken)
                const token = await repository.save({ value: "secret" })

                expect(token.id).to.match(/^[0-9a-f-]{36}$/)
                expect(
                    (await repository.findOneByOrFail({ id: token.id })).value,
                ).to.equal("secret")
            }),
        ))

    it("should reject unsupported operations with clear errors", () =>
        Promise.all(
            dataSources.map(async (dataSource) => {
                await expect(
                    dataSource
                        .createQueryBuilder()
                        .insert()
                        .into(YdbCategory)
                        .values({ name: "x" })
                        .orIgnore()
                        .execute(),
                ).to.be.rejectedWith(TypeORMError, "orIgnore()")

                await expect(
                    dataSource
                        .getRepository(YdbCategory)
                        .createQueryBuilder("c")
                        .setLock("pessimistic_write")
                        .getMany(),
                    // without transactions (stage 5) the lock is rejected before the driver is asked
                ).to.be.rejectedWith(PessimisticLockTransactionRequiredError)
            }),
        ))
})

describe("driver > ydb > repository options", () => {
    const options = setupSingleTestingConnection("ydb", {}) as
        YdbDataSourceOptions | undefined

    it("should reject foreign key actions", async () => {
        if (!options) return

        const dataSource = new DataSource({
            ...options,
            entities: [YdbCascade, YdbCategory],
        })

        await expect(dataSource.initialize()).to.be.rejectedWith(
            TypeORMError,
            'OnDeleteType "CASCADE" is not supported for ydb',
        )
        if (dataSource.isInitialized) await dataSource.destroy()
    })
})
