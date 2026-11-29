import { Column } from "../../../../../src/decorator/columns/Column"
import { PrimaryGeneratedColumn } from "../../../../../src/decorator/columns/PrimaryGeneratedColumn"
import { Entity } from "../../../../../src/decorator/entity/Entity"

@Entity("ydb_category")
export class YdbCategory {
    @PrimaryGeneratedColumn()
    id: number

    @Column()
    name: string
}
