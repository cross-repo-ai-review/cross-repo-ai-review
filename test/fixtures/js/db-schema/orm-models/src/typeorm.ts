import { Column, CreateDateColumn, Entity, JoinColumn, ManyToOne, PrimaryGeneratedColumn } from 'typeorm';

@Entity('organisations')
export class Organisation {
  @PrimaryGeneratedColumn()
  id!: number;

  @Column({ type: 'varchar', length: 200, unique: true })
  title!: string;
}

@Entity()
export class UserProfile {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ name: 'full_name', nullable: true })
  fullName?: string;

  @Column('text')
  bio!: string | null;

  @CreateDateColumn()
  createdAt!: Date;

  @ManyToOne(() => Organisation)
  @JoinColumn({ name: 'org_id' })
  organisation!: Organisation;

  notAColumn = 1;
}
