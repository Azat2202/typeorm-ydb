import { Column } from "../../../../../src/decorator/columns/Column"
import { PrimaryColumn } from "../../../../../src/decorator/columns/PrimaryColumn"
import { Entity } from "../../../../../src/decorator/entity/Entity"

@Entity("ydb_special_types")
export class YdbSpecialTypes {
    @PrimaryColumn("Int32")
    id: number

    @Column("Decimal", {
        precision: 35,
        scale: 9,
        nullable: true,
        default: "1.25",
    })
    decimal: string | null

    @Column("Interval", { nullable: true })
    interval: string | null

    @Column("Interval64", { nullable: true })
    interval64: string | null

    @Column("Date32", { nullable: true })
    date32: string | null

    @Column("Datetime64", { nullable: true })
    datetime64: string | null

    @Column("Timestamp64", { nullable: true })
    timestamp64: string | null
}
