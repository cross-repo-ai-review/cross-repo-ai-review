import graphene


class Episode(graphene.Enum):
    NEWHOPE = 4
    EMPIRE = 5


class Character(graphene.Interface):
    id = graphene.ID(required=True)
    name = graphene.String()


class Human(graphene.ObjectType):
    class Meta:
        interfaces = (Character,)

    home_planet = graphene.String()
    friends = graphene.List(graphene.NonNull(lambda: Character), required=True)
    appears_in = graphene.List(Episode)


class Droid(graphene.ObjectType):
    class Meta:
        name = "Robot"
        interfaces = (Character,)

    primary_function = graphene.String(required=True)


class SearchResult(graphene.Union):
    class Meta:
        types = (Human, Droid)


class HumanInput(graphene.InputObjectType):
    name = graphene.String(required=True)
    home_planet = graphene.String(default_value="Earth")


class CreateHuman(graphene.Mutation):
    class Arguments:
        input = HumanInput(required=True)

    ok = graphene.Boolean()
    human = graphene.Field(Human)


class Query(graphene.ObjectType):
    hero = graphene.Field(Character, episode=graphene.Argument(Episode))
    human = graphene.Field(Human, id=graphene.ID(required=True))
    search = graphene.List(SearchResult, text=graphene.String(default_value=""))


class Mutations(graphene.ObjectType):
    create_human = CreateHuman.Field()


schema = graphene.Schema(query=Query, mutation=Mutations)
