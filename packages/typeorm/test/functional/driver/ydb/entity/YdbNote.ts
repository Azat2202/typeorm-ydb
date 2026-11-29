import { Column } from "../../../../../src/decorator/columns/Column"
import { DeleteDateColumn } from "../../../../../src/decorator/columns/DeleteDateColumn"
import { PrimaryGeneratedColumn } from "../../../../../src/decorator/columns/PrimaryGeneratedColumn"
import { Entity } from "../../../../../src/decorator/entity/Entity"

@Entity("ydb_note")
export class YdbNote {
    @PrimaryGeneratedColumn()
    id: number

    @Column()
    text: string

    @DeleteDateColumn()
    deletedAt: Date | null
}
