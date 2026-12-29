import importlib
import sys
import os
from datetime import UTC, datetime
from pathlib import Path
import pytest
from sqlalchemy import create_engine, event
from sqlalchemy.exc import OperationalError
from sqlalchemy.orm import sessionmaker

# Setup: Add project root and pipeline dir to path so imports work.
root_dir = os.path.abspath(os.path.join(os.path.dirname(__file__), '..'))
sys.path.append(root_dir)
sys.path.append(os.path.join(root_dir, 'pipeline'))

from pipeline.models import Base, Place, Event, EventStage
from pipeline.promote_stage import promote_stage

@pytest.fixture
def db_session():
    """
    Setup: This creates a temporary, empty database in memory for each test.
    This ensures that one test doesn't mess up another test's data.
    """
    # ':memory:' means the database exists only in RAM and disappears after the test.
    engine = create_engine('sqlite:///:memory:')
    # Create all the tables (Place, Event, etc.) in this temporary DB.
    Base.metadata.create_all(engine)
    Session = sessionmaker(bind=engine)
    session = Session()
    yield session # This provides the 'session' to the test function.
    session.close() # Cleanup after the test finishes.

def test_place_creation(db_session):
    """
    Test: Can we save and load a City (Place) from the database?
    """
    # 1. Create a dummy city.
    new_place = Place(
        name="Test City",
        ocd_division_id="ocd-division/test",
        state="CA"
    )
    # 2. Add it to the DB and save (commit).
    db_session.add(new_place)
    db_session.commit()
    
    # 3. Try to find it again.
    retrieved = db_session.query(Place).filter_by(name="Test City").first()
    assert retrieved is not None
    assert retrieved.state == "CA"

def test_promotion_logic(db_session, mocker):
    """
    Test: Does the 'promotion' logic move data correctly?
    We want to ensure that a meeting in 'EventStage' moves to the 'Event' table.
    """
    # 1. Setup: Create a city first (needed for the foreign key link).
    place = Place(name="Belmont", ocd_division_id="ocd-belmont", state="CA")
    db_session.add(place)
    
    # 2. Add a meeting to the 'Staging' area (EventStage).
    staged = EventStage(
        name="Council Meeting",
        ocd_division_id="ocd-belmont",
        record_date=None # Will use today's date by default.
    )
    db_session.add(staged)
    db_session.commit()
    
    # 3. Mock: We 'trick' the promote_stage function into using our temporary DB
    # instead of the real Postgres database.
    mocker.patch('pipeline.promote_stage.db_connect', return_value=db_session.get_bind())
    
    # 4. Action: Run the promotion script.
    promote_stage()
    
    # 5. Verify: Did the meeting move?
    # It should now exist in the main 'Event' table.
    event = db_session.query(Event).filter_by(name="Council Meeting").first()
    assert event is not None
    assert event.place_id == place.id
    
    # And it should have been deleted from the 'Staging' table.
    staged_count = db_session.query(EventStage).count()
    assert staged_count == 0


def test_promotion_keeps_blocked_rows_in_event_stage(db_session, mocker):
    place = Place(name="Belmont", ocd_division_id="ocd-belmont", state="CA")
    db_session.add(place)
    db_session.add_all(
        [
            EventStage(name="Council Meeting", ocd_division_id="ocd-belmont"),
            EventStage(name="Blocked Meeting", ocd_division_id="ocd-missing"),
        ]
    )
    db_session.commit()

    mocker.patch('pipeline.promote_stage.db_connect', return_value=db_session.get_bind())

    promote_stage()

    assert db_session.query(Event).filter_by(name="Council Meeting").count() == 1
    remaining = db_session.query(EventStage).all()
    assert len(remaining) == 1
    assert remaining[0].name == "Blocked Meeting"


def test_promotion_honors_onboarding_city_and_start_time(db_session, mocker, monkeypatch):
    cupertino_division = "ocd-division/country:us/state:ca/place:cupertino"
    berkeley_division = "ocd-division/country:us/state:ca/place:berkeley"
    db_session.add_all(
        [
            Place(name="Cupertino", ocd_division_id=cupertino_division, state="CA"),
            Place(name="Berkeley", ocd_division_id=berkeley_division, state="CA"),
            EventStage(
                name="Fresh Cupertino Meeting",
                ocd_division_id=cupertino_division,
                scraped_datetime=datetime(2026, 8, 13, 13, 25, tzinfo=UTC),
            ),
            EventStage(
                name="Old Cupertino Meeting",
                ocd_division_id=cupertino_division,
                scraped_datetime=datetime(2026, 8, 12, 13, 25, tzinfo=UTC),
            ),
            EventStage(
                name="Fresh Berkeley Meeting",
                ocd_division_id=berkeley_division,
                scraped_datetime=datetime(2026, 8, 13, 13, 25, tzinfo=UTC),
            ),
        ]
    )
    db_session.commit()
    mocker.patch("pipeline.promote_stage.db_connect", return_value=db_session.get_bind())
    monkeypatch.setenv("PIPELINE_ONBOARDING_CITY", "cupertino")
    monkeypatch.setenv("PIPELINE_ONBOARDING_STARTED_AT_UTC", "2026-08-13T13:20:40Z")

    promote_stage()

    assert [event.name for event in db_session.query(Event).all()] == ["Fresh Cupertino Meeting"]
    assert {event.name for event in db_session.query(EventStage).all()} == {
        "Old Cupertino Meeting",
        "Fresh Berkeley Meeting",
    }


@pytest.mark.parametrize("onboarding_started_at", ["", "invalid"])
def test_promotion_with_invalid_onboarding_start_fails_before_mutation(
    db_session,
    mocker,
    monkeypatch,
    onboarding_started_at,
):
    cupertino_division = "ocd-division/country:us/state:ca/place:cupertino"
    berkeley_division = "ocd-division/country:us/state:ca/place:berkeley"
    db_session.add_all(
        [
            Place(name="Cupertino", ocd_division_id=cupertino_division, state="CA"),
            Place(name="Berkeley", ocd_division_id=berkeley_division, state="CA"),
            EventStage(name="Cupertino Meeting", ocd_division_id=cupertino_division),
            EventStage(name="Berkeley Meeting", ocd_division_id=berkeley_division),
        ]
    )
    db_session.commit()
    mocker.patch("pipeline.promote_stage.db_connect", return_value=db_session.get_bind())
    monkeypatch.setenv("PIPELINE_ONBOARDING_CITY", "cupertino")
    monkeypatch.setenv("PIPELINE_ONBOARDING_STARTED_AT_UTC", onboarding_started_at)

    with pytest.raises(ValueError, match="PIPELINE_ONBOARDING_STARTED_AT_UTC"):
        promote_stage()

    assert db_session.query(Event).count() == 0
    assert {event.name for event in db_session.query(EventStage).all()} == {
        "Cupertino Meeting",
        "Berkeley Meeting",
    }


def test_promotion_fails_on_unmigrated_schema(mocker, caplog):
    engine = create_engine("sqlite:///:memory:")
    rollback_observed = False

    def record_rollback(_connection) -> None:
        nonlocal rollback_observed
        rollback_observed = True

    event.listen(engine, "rollback", record_rollback)
    mocker.patch("pipeline.promote_stage.db_connect", return_value=engine)

    with pytest.raises(OperationalError):
        promote_stage()

    assert rollback_observed is True
    assert "Error during promotion" in caplog.text
    engine.dispose()


def test_db_connect_requires_explicit_database_url(monkeypatch):
    import pipeline.models as models

    monkeypatch.delenv("DATABASE_URL", raising=False)
    models = importlib.reload(models)

    with pytest.raises(RuntimeError, match="DATABASE_URL is not set"):
        models.db_connect()


@pytest.mark.parametrize("scheme", ["postgresql", "postgresql+psycopg2", "postgresql+asyncpg"])
def test_db_connect_preserves_postgresql_driver_and_options(monkeypatch, scheme):
    from pipeline.model_runtime import db_connect_with

    monkeypatch.setenv("DATABASE_URL", f"{scheme}://user:p%40ss@localhost/db?application_name=test")
    engine = db_connect_with(create_engine)
    try:
        assert engine.driver == ("asyncpg" if scheme == "postgresql+asyncpg" else "psycopg2")
        assert engine.url.password == "p@ss"
        assert engine.url.query["application_name"] == "test"
    finally:
        engine.dispose()


def test_db_connect_uses_postgresql_pooling(monkeypatch, mocker):
    import pipeline.models as models

    database_url = "postgresql://town-council:test@localhost/town_council"
    monkeypatch.setenv("DATABASE_URL", database_url)
    models = importlib.reload(models)
    create_engine_mock = mocker.patch.object(models, "create_engine", autospec=True)

    models.db_connect()

    create_engine_mock.assert_called_once_with(
        "postgresql+psycopg2://town-council:test@localhost/town_council",
        pool_size=10,
        max_overflow=20,
        pool_timeout=30,
        pool_recycle=1800,
        pool_pre_ping=True,
    )


def test_db_connect_allows_explicit_sqlite_url_without_fallback_pooling(monkeypatch, mocker):
    import pipeline.models as models

    database_url = "sqlite:///:memory:"
    monkeypatch.setenv("DATABASE_URL", database_url)
    models = importlib.reload(models)
    create_engine_mock = mocker.patch.object(models, "create_engine", autospec=True)

    models.db_connect()

    create_engine_mock.assert_called_once_with(database_url)


def test_models_facade_exports_public_orm_surface():
    import pipeline.models as models

    expected_names = [
        "Base",
        "db_connect",
        "create_tables",
        "VECTOR_COLUMN_TYPE",
        "IssueType",
        "DataIssue",
        "Place",
        "Organization",
        "Person",
        "Membership",
        "UrlStage",
        "EventStage",
        "Event",
        "AgendaItem",
        "SemanticEmbedding",
        "UrlStageHist",
        "Catalog",
        "Document",
    ]

    assert all(hasattr(models, name) for name in expected_names)


def test_models_facade_registers_all_tables_in_single_metadata():
    import pipeline.models as models

    assert set(models.Base.metadata.tables) == {
        "agenda_item",
        "catalog",
        "data_issue",
        "document",
        "event",
        "event_stage",
        "membership",
        "organization",
        "person",
        "place",
        "semantic_embedding",
        "url_stage",
        "url_stage_hist",
    }


def test_model_implementation_modules_do_not_import_facade():
    module_paths = [
        "pipeline/model_base.py",
        "pipeline/model_runtime.py",
        "pipeline/model_civic.py",
        "pipeline/model_events.py",
        "pipeline/model_records.py",
    ]

    for module_path in module_paths:
        assert "pipeline.models" not in (Path(root_dir) / module_path).read_text(encoding="utf-8")
