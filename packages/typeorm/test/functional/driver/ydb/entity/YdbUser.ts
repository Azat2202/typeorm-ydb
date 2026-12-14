import { Column } from "../../../../../src/decorator/columns/Column"
import { CreateDateColumn } from "../../../../../src/decorator/columns/CreateDateColumn"
import { PrimaryGeneratedColumn } from "../../../../../src/decorator/columns/PrimaryGeneratedColumn"
import { UpdateDateColumn } from "../../../../../src/decorator/columns/UpdateDateColumn"
import { VersionColumn } from "../../../../../src/decorator/columns/VersionColumn"
import { Entity } from "../../../../../src/decorator/entity/Entity"
import { OneToMany } from "../../../../../src/decorator/relations/OneToMany"
import { YdbPhoto } from "./YdbPhoto"

@Entity("ydb_user")
export class YdbUser {
    @PrimaryGeneratedColumn()
    id: number

    @Column()
    name: string

    @Column({ default: "draft" })
    status: string

    @CreateDateColumn()
    createdAt: Date

    @UpdateDateColumn()
    updatedAt: Date

    @VersionColumn()
    version: number

    @OneToMany(() => YdbPhoto, (photo) => photo.user)
    photos: YdbPhoto[]
}
