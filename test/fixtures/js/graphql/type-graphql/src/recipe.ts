import { Arg, Field, FieldResolver, ID, InputType, Int, ObjectType, Query, Resolver, Root, createUnionType } from 'type-graphql';

@ObjectType()
export class Recipe {
  @Field((type) => ID)
  id: string;

  @Field()
  title: string;

  @Field({ nullable: true })
  description?: string;

  @Field((type) => [String])
  ingredients: string[];

  @Field()
  get ingredientCount(): number {
    return this.ingredients.length;
  }
}

@ObjectType()
export class Cook {
  @Field()
  name: string;
}

export const SearchResult = createUnionType({
  name: 'SearchResult',
  types: () => [Recipe, Cook] as const,
});

@InputType()
export class RecipeInput {
  @Field()
  title: string;

  @Field((type) => [String], { nullable: true })
  ingredients?: string[];
}

@Resolver((of) => Recipe)
export class RecipeResolver {
  @Query((returns) => Recipe, { nullable: true })
  async recipe(@Arg('id', (type) => ID) id: string): Promise<Recipe | undefined> {
    return undefined;
  }

  @Query((returns) => [SearchResult])
  search(@Arg('phrase') phrase: string, @Arg('limit', (type) => Int, { defaultValue: 10 }) limit: number) {
    return [];
  }

  @FieldResolver()
  rating(@Root() recipe: Recipe): number {
    return 5;
  }
}
